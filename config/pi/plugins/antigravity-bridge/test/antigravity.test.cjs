const assert = require("node:assert/strict");
const { test, before, after } = require("node:test");
const { ChildProcess } = require("node:child_process");
const { once } = require("node:events");
const { chmodSync, existsSync, realpathSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, statSync } = require("node:fs");
const { pathToFileURL } = require("node:url");
const { createHash, randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { dirname, join } = require("node:path");
const { tmpdir } = require("node:os");
const { request: httpRequest } = require("node:http");

const { PI_PACKAGE, createPiJiti } = require("./pi-loader.cjs");
const { createNativeTrajectoryDb, protoBlob, protoField, protoFieldAt: nativeField, readDbRows: importedRows } = require("./antigravity-helpers.cjs");
const CUSTOM = join(__dirname, "..");
const jiti = createPiJiti(__filename);
let createAntigravityBridge, createNativeUsageReader, registerAntigravity, ai, model, estimateMessageTokens, splitPromptText, AGENT_DEFINITION, HISTORY_IMPORT_POLICY, mcpServerName;
const mcpGuidance = (tools = [tool]) => `Use only the Pi tools exposed through MCP. Short tool names in the following instructions refer to their mcp_${mcpServerName(tools)}_<name> counterparts.`;
const user = (content) => ({ role: "user", content, timestamp: 0 });
const assistantText = (text, extra = {}) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 0, ...extra });
const toolResult = (callIdOrAnswer, text = "done", { toolName = "echo", ...extra } = {}) => {
  if (typeof callIdOrAnswer !== "string") assert.equal(callIdOrAnswer.content[0]?.type, "toolCall");
  return {
    role: "toolResult",
    toolCallId: typeof callIdOrAnswer === "string" ? callIdOrAnswer : callIdOrAnswer.content[0].id,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 0,
    ...extra,
  };
};
const tool = { name: "echo", description: "Echo input", parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } };
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); }
  throw new Error("Expected asynchronous state was not reached");
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
const configFingerprint = (prompt, env, root, tools = [tool]) => createHash("sha256").update(JSON.stringify([
  AGENT_DEFINITION, HISTORY_IMPORT_POLICY, mcpGuidance(tools), CUSTOM, prompt, tools, env, root,
])).digest("hex");

before(async () => {
  ({ createAntigravityBridge } = await jiti.import(join(CUSTOM, "core/bridge.ts")));
  ({ createNativeUsageReader } = await jiti.import(join(CUSTOM, "core/usage.ts")));
  ({ registerAntigravity } = await jiti.import(join(CUSTOM, "pi/index.ts")));
  ({ AGENT_DEFINITION, mcpServerName } = await jiti.import(join(CUSTOM, "core/transport.ts")));
  ({ HISTORY_IMPORT_POLICY, splitPromptText } = await jiti.import(join(CUSTOM, "core/history.ts")));
  ai = await jiti.import("@earendil-works/pi-ai");
  ({ estimateMessageTokens } = await jiti.import(join(PI_PACKAGE, "node_modules/@earendil-works/pi-ai/dist/utils/estimate.js")));
  model = { ...ai.getModel("anthropic", "claude-haiku-4-5"), id: "gemini-test", provider: "antigravity", api: "antigravity" };
});

function textInputTokens(text) {
  return estimateMessageTokens(user(text.replace(/[^\x00-\x7f]/gu, ""))) + [...text].filter(char => char.codePointAt(0) > 127).length;
}

async function finishAdmission(h, selected, input) {
  const stream = h.bridge.streamSimple(selected, input, h.settings);
  let answer;
  const result = stream.result().then(value => { answer = value; return value; });
  await until(() => answer || h.connections.some(connection => connection.prompts.length));
  const active = h.connections.find(connection => connection.prompts.length);
  if (active) { active.chunk("Done"); active.finish(); }
  return { answer: await result, active };
}

function fitInputBudget(unit, tokens) {
  const count = text => splitPromptText(text).reduce((sum, chunk) => sum + textInputTokens(chunk), 0);
  let low = 0, high = Math.ceil(tokens * 4 / unit.length);
  assert.ok(count(unit.repeat(high)) > tokens);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (count(unit.repeat(middle)) <= tokens) low = middle;
    else high = middle - 1;
  }
  let text = unit.repeat(low);
  while (count(text + "x") <= tokens) text += "x";
  assert.equal(count(text), tokens);
  assert.equal(count(text + "x"), tokens + 1);
  return text;
}

const agentCapabilities = {
  _meta: { antigravity: { systemPrompt: { append: true } } },
  mcpCapabilities: { http: true },
  promptCapabilities: { image: true, embeddedContext: true },
  sessionCapabilities: { close: {} },
};

function harness(t, initialized = { agentCapabilities }, session = {}, options = {}) {
  const connections = [];
  const usageReader = () => {
    let toolUsage;
    return {
      beginPrompt() { toolUsage = undefined; },
      observeContext() { options.observeContext?.(); },
      readTool() {
        toolUsage = options.toolUsage ?? { index: 0, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
        return { ...toolUsage, generationIndex: toolUsage.index, totalTokens: toolUsage.input + toolUsage.cacheRead + toolUsage.output, generations: [toolUsage],
          contextIntegrity: options.toolIntegrity ?? { status: "intact" } };
      },
      readCompletion(used) {
        const row = (typeof options.lastUsage === "function" ? options.lastUsage(used) : options.lastUsage)
          ?? { index: toolUsage ? 1 : 0, input: used, output: 0, cacheRead: 0, cacheWrite: 0 };
        return { ...row, generationIndex: row.index, totalTokens: used, generations: (typeof options.generations === "function" ? options.generations(used) : options.generations) ?? [...(toolUsage ? [toolUsage] : []), row],
          contextIntegrity: (typeof options.lastIntegrity === "function" ? options.lastIntegrity() : options.lastIntegrity) ?? { status: "intact" } };
      },
    };
  };
  const bridge = createAntigravityBridge({ usageReader, ...options, cwd: options.cwd ?? (() => CUSTOM), connect: async (cwd, handlers, tools, env, signal, profile) => {
    let used;
    const update = params => {
      if (params.sessionId === connection.sessionId && params.update?.sessionUpdate === "usage_update"
        && Number.isSafeInteger(params.update.used) && params.update.used > 0) used = params.update.used;
      handlers.update(params);
    };
    const connection = {
      cwd, handlers: { ...handlers, update }, tools, profile, initialized: options.initialized?.(profile) ?? initialized, mcpServer: { name: mcpServerName(tools), type: "http", url: `http://fixture.invalid/mcp/${connections.length}` },
      calls: [], prompts: [], watchdogs: [], closed: false,
      cancel(sessionId) {
        this.calls.push({ method: "session/cancel", params: { sessionId } });
        if (options.cancel) return options.cancel(this);
        this.prompts.at(-1).resolve({ stopReason: "cancelled" });
      },
      close() { this.closed = true; return options.stopped?.(this) ?? Promise.resolve(); },
      setPromptWatchdog(sessionId, settings) { this.watchdogs.push({ sessionId, settings }); },
      request(method, params, settings) {
        this.calls.push({ method, params });
        options.request?.(method, params);
        if (method === "session/new" || method === "session/resume") {
          this.sessionId = params.sessionId ?? (profile?.historyTarget ? randomUUID() : `session-${connections.length}`);
          if (method === "session/new") options.newSession?.(this);
          return Promise.resolve({ sessionId: this.sessionId, ...session });
        }
        if (method === "session/close") return options.sessionClose?.(this) ?? Promise.resolve({});
        if (method === "session/set_config_option" || method === "session/set_model") return Promise.resolve({});
        if (method === "session/prompt") {
          used = undefined;
          const pending = deferred();
          this.prompts.push({ params, settings, ...pending });
          return pending.promise;
        }
        throw new Error(`Unexpected request: ${method}`);
      },
      chunk(text, sessionUpdate = "agent_message_chunk", sessionId = this.sessionId) {
        update({ sessionId, update: { sessionUpdate, content: { type: "text", text } } });
      },
      finish(response = { stopReason: "end_turn" }) {
        const total = response.usage ? (response.usage.inputTokens ?? 0) + (response.usage.outputTokens ?? 0) + (response.usage.cachedReadTokens ?? 0) : 1;
        if (!options.omitUsageUpdate) update({ sessionId: this.sessionId, update: { sessionUpdate: "usage_update", used: used ?? total } });
        this.prompts.at(-1).resolve(response);
      },
    };
    connections.push(connection);
    await options.connectionReady?.(connection);
    return connection;
  } });
  t.after(() => bridge.reset());
  const stream = (messages, settings = {}, systemPrompt = "Use Pi tools only.") => bridge.streamSimple(model,
    ai.normalizeContext({ systemPrompt, tools: [tool], messages }), settings);
  return { bridge, connections, stream };
}

async function started(h, messages, index = 0, settings = {}, systemPrompt) {
  const stream = h.stream(messages, settings, systemPrompt);
  await until(() => h.connections[index]?.prompts.length > 0);
  return { stream, connection: h.connections[index] };
}

async function finishTurn(turn, text = "done", response) {
  turn.connection.chunk(text);
  turn.connection.finish(response);
  const answer = await turn.stream.result();
  assert.equal(answer.stopReason, "stop");
  return answer;
}

async function enterToolGap(h, {
  history = [user("use echo")],
  index = 0,
  settings = h.settings ?? {},
  toolName = "echo",
  args = { value: "hello" },
  resultText = "done",
  catchPending = false,
} = {}) {
  const first = await started(h, history, index, settings);
  let pending = first.connection.handlers.tool(toolName, args);
  if (catchPending) pending = pending.catch((error) => error);
  const answer = await first.stream.result();
  const result = toolResult(answer, resultText, { toolName });
  return { ...first, history, pending, answer, result };
}

function importFixture(t, extra = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-import-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databases = [];
  const h = harness(t, { agentCapabilities, agentInfo: { version: extra.version ?? "1.5.15" } }, extra.session ?? {}, {
    piSessionId: () => "pi-import-owner",
    initialized: profile => profile?.historyTarget ? {
      agentCapabilities: { ...agentCapabilities, mcpCapabilities: { http: false } }, agentInfo: { version: extra.version ?? "1.5.15" },
    } : undefined,
    ...extra,
    newSession(connection) {
      if (!connection.profile?.historyTarget) return;
      const path = join(connection.profile.geminiDir, "antigravity-cli", "conversations", connection.sessionId + ".db");
      createNativeTrajectoryDb(path, {
        sessionId: connection.sessionId,
        stepsConstraint: extra.failInsert ? "CHECK (idx < 1)" : "",
        badLayout: extra.badLayout,
      });
      databases.push(path);
    },
  });
  return { ...h, root, databases, settings: { env: { GEMINI_HOME: root } } };
}
const importedHistory = () => [user("prior"), assistantText("old answer"), user("new request")];

test("long first prompts preserve ASCII, Chinese, multibyte text and separators in one active request", async (t) => {
  for (const inputs of [
    ["x".repeat(184998) + "FINAL instruction crosses the split"],
    ["x".repeat(185000) + "\n"],
    ["中文".repeat(40000)],
    ["😀".repeat(50000)],
    ["a".repeat(180000) + "\r\n\r\n", "中".repeat(4000) + "\n\nEND instruction"],
    [[{ type: "text", text: "x".repeat(100000) }, { type: "text", text: "y".repeat(90000) }]],
  ]) {
    const h = importFixture(t, { independent: true, onImport: () => assert.fail("Splitting is lossless") });
    const messages = inputs.map(user), original = structuredClone(messages);
    const expected = inputs.map(input => typeof input === "string" ? input : input.map(block => block.text).join("")).join("\n\n");
    const { stream, connection } = await started(h, messages, 1, h.settings);
    const rows = importedRows(h.databases[0]);
    assert.ok(rows.every(row => row.step_type === 14));
    const chunks = [...rows.map(row => nativeField(row.step_payload, 19, 2).toString()), connection.prompts[0].params.prompt[0].text];
    assert.ok(chunks.every(chunk => chunk.isWellFormed() && Buffer.byteLength(chunk) <= 185000));
    assert.equal(chunks.join(""), expected);
    assert.equal(connection.prompts[0].params.prompt.length, 1);
    assert.equal(h.connections[0].closed, true);
    assert.equal(h.connections.reduce((sum, item) => sum + item.prompts.length, 0), 1);
    await finishTurn({ stream, connection });
    assert.deepEqual(messages, original);
  }
});

test("long current input rebuilds live and resumed sessions without changing old databases or Pi bookkeeping", async (t) => {
  for (const restore of [false, true]) {
    let saved;
    const h = importFixture(t, { save: state => { saved = structuredClone(state); return true; }, claim: () => true });
    const messages = importedHistory();
    const first = await started(h, messages, 1, h.settings);
    messages.push(await finishTurn(first, "first answer"));
    h.bridge.settle();
    const oldBytes = readFileSync(h.databases[0]);
    if (restore) { h.bridge.reset(); h.bridge.restore(saved); }
    messages.push(user("z".repeat(184998) + "FINAL instruction crosses boundary"));
    const original = structuredClone(messages);
    const next = await started(h, messages, 3, h.settings);
    assert.equal(first.connection.closed, true);
    assert.equal(h.connections[2].closed, true);
    assert.notEqual(next.connection.sessionId, first.connection.sessionId);
    assert.deepEqual(readFileSync(h.databases[0]), oldBytes);
    const rows = importedRows(h.databases[1]);
    assert.deepEqual(rows.map(row => row.step_type), [14, 15, 14, 15, 14]);
    assert.equal(nativeField(rows[0].step_payload, 19, 2).toString(), "prior");
    assert.equal(nativeField(rows[3].step_payload, 20, 1).toString(), "first answer");
    assert.equal(nativeField(rows[4].step_payload, 19, 2).toString() + next.connection.prompts[0].params.prompt[0].text, messages.at(-1).content);
    const answer = await finishTurn(next, "second answer");
    assert.deepEqual(messages, original);
    h.bridge.settle();
    const ledger = [...messages, answer];
    assert.equal(saved.historyLength, ledger.length);
    assert.equal(saved.historyKey, createHash("sha256").update(JSON.stringify(ledger.map(({ role, content, toolCallId, toolName, isError }) => ({ role, content, toolCallId, toolName, isError })))).digest("hex"));
    h.bridge.reset(); h.bridge.restore(saved);
    const resumed = await started(h, [...ledger, user("follow up")], 4, h.settings);
    assert.equal(resumed.connection.sessionId, next.connection.sessionId);
    assert.equal(h.databases.length, 2);
    assert.deepEqual(resumed.connection.prompts[0].params.prompt, [{ type: "text", text: "follow up" }]);
    await finishTurn(resumed);
  }
});

test("independent imports preserve history beyond the removed byte cap", async (t) => {
  const h = importFixture(t, { independent: true });
  const messages = [user("old"), assistantText("a".repeat(400000)), user("recent"), assistantText("b".repeat(100000)), user("summarize")];
  const original = structuredClone(messages);
  const turn = await started(h, messages, 1, h.settings);
  const rows = importedRows(h.databases[0]);
  assert.deepEqual(rows.map(row => nativeField(row.step_payload, row.step_type === 14 ? 19 : 20, row.step_type === 14 ? 2 : 1).toString()),
    ["old", "a".repeat(400000), "recent", "b".repeat(100000)]);
  await finishTurn(turn, "Summary");
  assert.deepEqual(messages, original);
});

test("imports an over-limit tool result into a file of the new native session only when Pi can read it there", async (t) => {
  const read = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
  for (const [tools, localTools, saved] of [[[tool, read], () => true, true], [[tool], () => true, false], [[tool, read], () => false, false], [[tool, read], undefined, false]]) {
    const h = importFixture(t, { independent: true, ...(localTools && { localTools }) });
    const body = "B".repeat(60000) + "END";
    const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], stopReason: "toolUse", timestamp: 0 };
    const messages = [user("go"), call, toolResult("c1", body), assistantText("ok"), user("next")];
    const stream = h.bridge.streamSimple(model, ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools, messages }), h.settings);
    await until(() => h.connections[1]?.prompts.length > 0);
    const text = nativeField(importedRows(h.databases[0])[2].step_payload, 140, 2, 1).toString();
    const file = join(h.root, "antigravity-cli", "brain", h.connections[0].sessionId, ".system_generated", "steps", "2", "output.txt");
    assert.equal(existsSync(file), saved);
    if (saved) {
      assert.equal(readFileSync(file, "utf8"), body);
      assert.ok(text.endsWith("END\n\nThe output was large and was saved to: " + pathToFileURL(file).href));
    } else assert.ok(text.endsWith("END"));
    assert.ok(Buffer.byteLength(text) <= 48 * 1024);
    await finishTurn({ stream, connection: h.connections[1] });
  }
});

test("a saved session pointing to saved results resumes only while Pi's tools run here, and a pending tool still continues", async (t) => {
  const read = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
  for (const later of [true, false]) {
    let local = true, saved;
    const h = importFixture(t, { localTools: () => local, save: state => { saved = structuredClone(state); return true; }, claim: () => true });
    const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], stopReason: "toolUse", timestamp: 0 };
    const messages = [user("go"), call, toolResult("c1", "B".repeat(60000)), assistantText("ok"), user("next")];
    const ask = () => h.bridge.streamSimple(model, ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool, read], messages }), h.settings);
    let stream = ask();
    await until(() => h.connections[1]?.prompts.length > 0);
    const pending = h.connections[1].handlers.tool("echo", { value: "y" });
    const answer = await stream.result();
    assert.equal(answer.stopReason, "toolUse");
    messages.push(answer, toolResult(answer, "echoed"));
    local = false;
    stream = ask();
    await pending;
    assert.equal(h.connections.length, 2);
    messages.push(await finishTurn({ stream, connection: h.connections[1] }));
    h.bridge.settle();
    assert.equal(saved.pointers, true);
    h.bridge.reset(); h.bridge.restore(saved);
    local = later;
    messages.push(user("again"));
    const count = h.connections.length;
    stream = ask();
    await until(() => h.connections.length > count && h.connections.at(-1).prompts.length > 0);
    assert.equal(h.databases.length, later ? 1 : 2);
    assert.equal(h.connections.at(-1).sessionId === h.connections[1].sessionId, later);
    await finishTurn({ stream, connection: h.connections.at(-1) });
  }
});

test("a session pointing to saved results that cannot be imported again goes on after Pi's tools stop running here", async (t) => {
  const read = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
  for (const restore of [false, true]) {
    let local = true, saved;
    const h = importFixture(t, { localTools: () => local, save: state => { saved = structuredClone(state); return true; }, claim: () => true });
    const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], stopReason: "toolUse", timestamp: 0 };
    const messages = [user("go"), call, toolResult("c1", "B".repeat(60000)), assistantText("ok"), user("next")];
    const ask = () => h.bridge.streamSimple(model, ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool, read], messages }), h.settings);
    let stream = ask();
    await until(() => h.connections[1]?.prompts.length > 0);
    // A reply the history import refuses (one still streaming), the session's history otherwise unchanged.
    messages.push({ ...await finishTurn({ stream, connection: h.connections[1] }), stopReason: "pending" });
    h.bridge.settle();
    assert.equal(saved.pointers, true);
    if (restore) { h.bridge.reset(); h.bridge.restore(saved); }
    local = false;
    messages.push(user("again"));
    const count = h.connections.length;
    stream = ask();
    await until(() => h.connections.at(-1).prompts.length > (restore ? 0 : 1) && (!restore || h.connections.length > count));
    assert.equal(h.databases.length, 1);
    assert.equal(h.connections.at(-1).sessionId, h.connections[1].sessionId);
    await finishTurn({ stream, connection: h.connections.at(-1) });
  }
});

test("a saved session without saved results resumes whether or not Pi's tools run here", async (t) => {
  const read = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
  for (const local of [true, false]) {
    let saved;
    const h = importFixture(t, { localTools: () => local, save: state => { saved = structuredClone(state); return true; }, claim: () => true });
    const messages = [user("go"), assistantText("ok"), user("next")];
    const ask = () => h.bridge.streamSimple(model, ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool, read], messages }), h.settings);
    let stream = ask();
    await until(() => h.connections[1]?.prompts.length > 0);
    messages.push(await finishTurn({ stream, connection: h.connections[1] }));
    h.bridge.settle();
    assert.equal(saved.pointers, undefined);
    h.bridge.reset(); h.bridge.restore(saved);
    messages.push(user("again"));
    stream = ask();
    await until(() => h.connections[2]?.prompts.length > 0);
    assert.equal(h.connections[2].sessionId, h.connections[1].sessionId);
    assert.equal(h.databases.length, 1);
    await finishTurn({ stream, connection: h.connections[2] });
  }
});

test("Pi's tools run on this machine unless pi-exec's latest environment is another or unavailable", async () => {
  const { toolsRunHere } = await jiti.import(join(CUSTOM, "pi/index.ts"));
  const env = (data) => ({ type: "custom", customType: "env-state", data });
  assert.equal(toolsRunHere([]), true);
  assert.equal(toolsRunHere([env({ environment: "ssh:box:/srv" , home: "/home/u" }), env({ environment: null })]), true);
  assert.equal(toolsRunHere([env({ environment: null }), { type: "message" }, env({ environment: "ssh:box:/srv", home: "/home/u" })]), false);
  assert.equal(toolsRunHere([env({ environment: null, error: "Execution environment ssh:box is unavailable." })]), false);
  assert.equal(toolsRunHere([{ type: "custom", customType: "other", data: { environment: "ssh:box:/srv" } }]), true);
});

test("imports the history again once Pi's tools stop running where a saved result's file is", async (t) => {
  const read = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
  let local = true;
  const h = importFixture(t, { localTools: () => local });
  const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], stopReason: "toolUse", timestamp: 0 };
  const messages = [user("go"), call, toolResult("c1", "B".repeat(60000)), assistantText("ok"), user("next")];
  const ask = () => h.bridge.streamSimple(model, ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool, read], messages }), h.settings);
  let stream = ask();
  await until(() => h.connections[1]?.prompts.length > 0);
  messages.push(await finishTurn({ stream, connection: h.connections[1] }));
  assert.match(nativeField(importedRows(h.databases[0])[2].step_payload, 140, 2, 1).toString(), /saved to: file:/);
  local = false;
  messages.push(user("again"));
  stream = ask();
  await until(() => h.connections[3]?.prompts.length > 0);
  assert.equal(h.databases.length, 2);
  assert.doesNotMatch(nativeField(importedRows(h.databases[1])[2].step_payload, 140, 2, 1).toString(), /saved to/);
  await finishTurn({ stream, connection: h.connections[3] });
});

test("a request whose working directory does not exist says so before Antigravity's folder or a checkpoint is touched", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-cwd-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "missing");
  let claimed = false;
  const bridge = createAntigravityBridge({ cwd: () => cwd, piSessionId: () => "pi-cwd-owner", claim: () => { claimed = true; return true; }, connect: async () => assert.fail("agy started") });
  bridge.restore({ sessionId: randomUUID(), imported: true, configuration: "x", historyLength: 1, historyKey: "x" });
  const answer = await bridge.streamSimple(model, ai.normalizeContext({ systemPrompt: "s", tools: [tool], messages: importedHistory() }), { env: { GEMINI_HOME: "relative" } }).result();
  assert.equal(answer.errorMessage, `Working directory does not exist: ${cwd}\nCannot start Antigravity.`);
  assert.equal(claimed, false);
});

test("a new turn on a live session says the working directory is gone", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-cwd-live-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = harness(t, undefined, {}, { cwd: () => dir });
  const messages = [user("hi")];
  const first = await started(h, messages);
  messages.push(await finishTurn(first));
  rmSync(dir, { recursive: true });
  const answer = await h.stream([...messages, user("again")]).result();
  assert.equal(answer.errorMessage, `Working directory does not exist: ${dir}\nCannot start Antigravity.`);
});

test("admission counts Pi's own result for a call imported without one", async (t) => {
  const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], stopReason: "toolUse", timestamp: 0 };
  const answered = [user("go"), call, toolResult("c1", "No result provided", { isError: true }), user("next")], orphaned = [user("go"), call, user("next")];
  const passes = async (messages, contextWindow) => {
    const h = importFixture(t, { independent: true });
    const { answer } = await finishAdmission(h, { ...model, contextWindow }, ai.normalizeContext({ systemPrompt: "s", tools: [tool], messages }));
    return answer.stopReason === "stop";
  };
  let low = 1, high = 100000;
  while (low < high) { const mid = Math.floor((low + high) / 2); if (await passes(answered, mid)) high = mid; else low = mid + 1; }
  assert.equal(await passes(orphaned, low - 1), false);
  assert.equal(await passes(orphaned, low), true);
});

test("imports the whole prefix once after writer stop and sends only the new user suffix", async (t) => {
  const stopped = deferred(), notices = [];
  let saved;
  const h = importFixture(t, { stopped: c => c.calls.some(x => x.method === "session/close") ? stopped.promise : undefined,
    save: state => { saved = state; return true; }, claim: () => true,
    onImport(losses) {
      assert.equal(h.connections[1].calls[0].method, "session/resume");
      assert.ok(h.connections[1].calls.some(call => call.method === "session/set_model"));
      assert.equal(h.connections[1].prompts.length, 0);
      notices.push(losses);
    },
  });
  const messages = importedHistory();
  messages[0].content = "中文".repeat(40000);
  messages.splice(2, 0,
    { role: "assistant", content: [{ type: "toolCall", id: "completed-call", name: "echo", arguments: { value: "old input" } }], stopReason: "toolUse", timestamp: 0 },
    { role: "toolResult", toolCallId: "completed-call", toolName: "echo", content: [{ type: "text", text: "old receipt".repeat(5_000) }, { type: "image", mimeType: "image/png", data: "AA==" }], isError: false, timestamp: 0 });
  const stream = h.stream(messages, { ...h.settings, sessionId: "pi-import-owner" });
  await until(() => h.connections[0]?.closed);
  assert.equal(importedRows(h.databases[0]).length, 0);
  assert.equal(h.connections.length, 1);
  assert.equal(saved, undefined);
  assert.deepEqual(notices, []);
  stopped.resolve();
  await until(() => h.connections[1]?.prompts.length);
  const initial = h.connections[0], resumed = h.connections[1];
  assert.deepEqual(notices, [{ toolResultsTruncated: 1, toolResultsMissing: 0, toolImagesOmitted: 1, userImagesOmitted: 0 }]);
  assert.deepEqual(initial.calls.map(x => x.method), ["session/new", "session/close"]);
  assert.deepEqual(initial.tools, []);
  assert.deepEqual(initial.calls[0].params.mcpServers, []);
  await assert.rejects(initial.handlers.tool("echo", { value: "must not execute" }), /history setup cannot execute tools/);
  assert.deepEqual(resumed.tools, [tool]);
  assert.equal(initial.prompts.length, 0);
  assert.deepEqual(importedRows(h.databases[0]).map(row => row.step_type), [14, 14, 15, 15, 132]);
  assert.equal(resumed.calls[0].method, "session/resume");
  assert.equal(resumed.sessionId, initial.sessionId);
  assert.deepEqual(initial.profile, { ...resumed.profile, historyTarget: true });
  assert.notEqual(resumed.mcpServer.url, initial.mcpServer.url);
  assert.deepEqual(resumed.prompts[0].params.prompt, [{ type: "text", text: "new request" }]);
  assert.deepEqual(resumed.profile, { geminiDir: h.root });
  assert.equal(dirname(dirname(h.databases[0])), join(h.root, "antigravity-cli"));
  resumed.chunk("completed"); resumed.finish();
  const answer = await stream.result();
  assert.equal(answer.stopReason, "stop");
  assert.equal(saved, undefined);
  h.bridge.settle();
  assert.equal(saved.appDataDir, undefined);
  assert.equal(saved.imported, true);
  h.bridge.reset(); h.bridge.restore(saved);
  const next = await started(h, [...messages, answer, user("follow up")], 2, h.settings);
  assert.equal(next.connection.calls[0].method, "session/resume");
  assert.deepEqual(next.connection.profile, resumed.profile);
  assert.equal(h.databases.length, 1);
  assert.equal(notices.length, 1);
  next.connection.chunk("done"); next.connection.finish();
  await next.stream.result();
});

test("shared-profile imports leave neighboring databases and the shared index untouched", async (t) => {
  for (const failInsert of [false, true]) {
    const h = importFixture(t, { failInsert });
    const profile = join(h.root, "antigravity-cli");
    mkdirSync(join(profile, "conversations"), { recursive: true });
    const neighbor = join(profile, "conversations", randomUUID() + ".db");
    const index = join(profile, "conversation_summaries.db");
    writeFileSync(neighbor, "existing-session");
    writeFileSync(index, "native-owned-index");
    if (failInsert) {
      assert.match((await h.stream(importedHistory(), h.settings).result()).errorMessage, /CHECK constraint/);
      assert.equal(importedRows(h.databases[0]).length, 0);
    } else {
      const next = await started(h, importedHistory(), 1, h.settings);
      next.connection.chunk("done"); next.connection.finish();
      await next.stream.result();
    }
    assert.equal(readFileSync(neighbor, "utf8"), "existing-session");
    assert.equal(readFileSync(index, "utf8"), "native-owned-index");
    assert.equal(readdirSync(join(profile, "conversations")).length, 2);
  }
});

test("a native new response cannot authorize an already existing session database", async (t) => {
  const existingId = randomUUID();
  const h = importFixture(t, { session: { sessionId: existingId } });
  const directory = join(h.root, "antigravity-cli", "conversations");
  mkdirSync(directory, { recursive: true });
  const existing = join(directory, existingId + ".db");
  writeFileSync(existing, "existing-session");
  const result = await h.stream(importedHistory(), h.settings).result();
  assert.match(result.errorMessage, /history storage layout is unsupported/);
  assert.equal(readFileSync(existing, "utf8"), "existing-session");
  assert.deepEqual(h.connections[0].calls.map(call => call.method), ["session/new"]);
  assert.equal(h.connections[0].closed, true);
  assert.equal(importedRows(h.databases[0]).length, 0);
});

test("legacy owned-profile checkpoints are invalidated without removing their directories", async (t) => {
  let saved;
  const h = importFixture(t, { save: state => { saved = state; return true; }, claim: () => true });
  const messages = importedHistory();
  const first = await started(h, messages, 1, h.settings);
  first.connection.chunk("done"); first.connection.finish();
  messages.push(await first.stream.result(), user("next"));
  h.bridge.settle();
  const oldName = "pi-history-" + randomUUID();
  mkdirSync(join(h.root, oldName));
  writeFileSync(join(h.root, oldName, "keep"), "old-owned-session");
  h.bridge.reset(); h.bridge.restore({ ...saved, appDataDir: oldName });
  const next = await started(h, messages, 3, h.settings);
  assert.equal(h.connections[2].calls[0].method, "session/new");
  assert.notEqual(next.connection.sessionId, saved.sessionId);
  assert.equal(readFileSync(join(h.root, oldName, "keep"), "utf8"), "old-owned-session");
  next.connection.chunk("done"); next.connection.finish();
  await next.stream.result();
});

test("inherited Gemini root changes invalidate checkpoints without touching the prior root", async (t) => {
  let saved;
  const previous = process.env.GEMINI_HOME;
  t.after(() => { if (previous === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = previous; });
  const h = importFixture(t, { save: state => { saved = state; return true; }, claim: () => true });
  process.env.GEMINI_HOME = h.root;
  const messages = importedHistory();
  const first = await started(h, messages, 1);
  first.connection.chunk("done"); first.connection.finish();
  messages.push(await first.stream.result(), user("next"));
  h.bridge.settle();
  const original = readFileSync(h.databases[0]);
  const otherRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-import-other-root-")));
  t.after(() => rmSync(otherRoot, { recursive: true, force: true }));
  process.env.GEMINI_HOME = otherRoot;
  h.bridge.reset(); h.bridge.restore(saved);
  const next = await started(h, messages, 3);
  assert.equal(h.connections[2].profile.geminiDir, otherRoot);
  assert.equal(h.connections[2].calls[0].method, "session/new");
  assert.deepEqual(readFileSync(h.databases[0]), original);
  next.connection.chunk("done"); next.connection.finish();
  await next.stream.result();
});

test("a newly created Gemini root keeps the first ordinary checkpoint valid", { timeout: 3000 }, async (t) => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "pi-new-gemini-root-")));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "new-root"), settings = { env: { GEMINI_HOME: root } };
  let saved;
  const h = harness(t, { agentCapabilities }, {}, {
    initialized(profile) {
      assert.deepEqual(profile, { geminiDir: root });
      mkdirSync(root, { recursive: true });
      return { agentCapabilities };
    },
    save: state => { saved = state; return true; }, claim: () => true,
  });
  const first = await started(h, [user("first")], 0, settings);
  first.connection.chunk("done"); first.connection.finish();
  const answer = await first.stream.result();
  h.bridge.settle(); h.bridge.reset(); h.bridge.restore(saved);
  const next = await started(h, [user("first"), answer, user("next")], 1, settings);
  assert.equal(next.connection.calls[0].method, "session/resume");
  assert.equal(next.connection.sessionId, saved.sessionId);
  next.connection.chunk("done"); next.connection.finish();
  assert.equal((await next.stream.result()).stopReason, "stop");
});

test("ordinary checkpoint resume also rejects a mismatched returned session ID", async (t) => {
  let saved;
  const session = {};
  const h = harness(t, { agentCapabilities }, session, { save: state => { saved = state; return true; }, claim: () => true });
  const first = await started(h, [user("hello")]);
  first.connection.chunk("done"); first.connection.finish();
  const answer = await first.stream.result();
  h.bridge.settle(); h.bridge.reset(); h.bridge.restore(saved);
  session.sessionId = "wrong-session";
  const result = await h.stream([user("hello"), answer, user("next")]).result();
  assert.match(result.errorMessage, /invalid session ID/);
  assert.equal(h.connections[1].calls[0].method, "session/resume");
  assert.equal(h.connections[1].prompts.length, 0);
});

test("history retains every turn and intermediate group with the full filtered checkpoint ledger", async (t) => {
  for (const middleGap of [false, true]) {
    let saved;
    const notices = [];
    const h = importFixture(t, { save: state => { saved = state; return true; }, claim: () => true, onImport: losses => notices.push(losses) });
    const messages = [
      user("old-user".repeat(12_500)),
      { role: "assistant", content: [{ type: "text", text: "old-reply".repeat(12_500) }], stopReason: "stop" },
      { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop" },
      user("a".repeat(100_000)),
      { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop" },
      { role: "assistant", content: [{ type: "text", text: "b".repeat(170_000) }], stopReason: "stop" },
      user("c".repeat(75_000)), user("d".repeat(75_000)),
    ];
    if (middleGap) messages.splice(5, 0, { role: "assistant", content: [{ type: "text", text: "intermediate".repeat(5_000) }], stopReason: "stop" });
    const original = structuredClone(messages);
    const next = await started(h, messages, 1, h.settings);
    const rows = importedRows(h.databases[0]);
    assert.deepEqual(rows.map(row => nativeField(row.step_payload, row.step_type === 14 ? 19 : 20, row.step_type === 14 ? 2 : 1).toString()),
      messages.slice(0, -2).map(message => typeof message.content === "string" ? message.content : message.content[0].text).filter(Boolean));
    assert.deepEqual(notices, []);
    assert.deepEqual(next.connection.prompts[0].params.prompt, [
      { type: "text", text: messages.at(-2).content }, { type: "text", text: "\n\n" }, { type: "text", text: messages.at(-1).content },
    ]);
    next.connection.chunk("done"); next.connection.finish();
    const answer = await next.stream.result();
    h.bridge.settle();
    assert.equal(saved.historyLength, messages.length + 1);
    assert.equal(saved.configuration, configFingerprint("Use Pi tools only.", h.settings.env, h.root));
    h.bridge.reset(); h.bridge.restore(saved);
    const resumed = await started(h, [...messages, answer, user("follow up")], 2, h.settings);
    assert.equal(resumed.connection.calls[0].method, "session/resume");
    assert.deepEqual(resumed.connection.prompts[0].params.prompt, [{ type: "text", text: "follow up" }]);
    assert.equal(h.databases.length, 1);
    assert.equal(notices.length, 0);
    await finishTurn(resumed, "finished");
    assert.deepEqual(messages, original);
  }
});

test("history import and owned resume accept versions at or above stable 1.5.15", async (t) => {
  for (const version of ["1.5.15", "1.5.15+build.1", "1.5.16-rc.1", "1.6.0-rc.1", "1.10.0", "2.0.0"]) {
    const h = importFixture(t, { version });
    const next = await started(h, importedHistory(), 1, h.settings);
    assert.equal(h.databases.length, 1, version);
    assert.equal(next.connection.calls[0].method, "session/resume", version);
    assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "new request" }]);
    next.connection.chunk("done"); next.connection.finish();
    assert.equal((await next.stream.result()).stopReason, "stop", version);
  }
});

test("old or unparseable import versions fail without a fallback prompt", async (t) => {
  for (const version of ["1.5.14", "1.5.15-rc.1", "1.5.15-rc.1+build.1", "1.4.99", "0.99.99", "unknown", "", "1.5", "9007199254740992.0.0"]) {
    const h = importFixture(t, { version });
    const messages = importedHistory();
    messages[0].content = "x".repeat(185001);
    const result = await h.stream(messages, h.settings).result();
    assert.equal(result.errorMessage, "Antigravity history import requires CLI 1.5.15 or later.", version);
    assert.equal(h.databases.length, 0);
    assert.equal(h.connections.length, 1);
    assert.equal(h.connections.reduce((n, c) => n + c.prompts.length, 0), 0);
    assert.deepEqual(readdirSync(h.root), []);
  }
});

test("missing import versions and downgraded owned checkpoints fail without fallback", async (t) => {
  const missing = importFixture(t, { initialized: () => ({ agentCapabilities }) });
  const refused = await missing.stream(importedHistory(), missing.settings).result();
  assert.equal(refused.errorMessage, "Antigravity history import requires CLI 1.5.15 or later.");
  assert.equal(missing.connections.length, 1);
  assert.equal(missing.connections[0].prompts.length, 0);
  assert.deepEqual(readdirSync(missing.root), []);

  let saved, version = "1.5.16";
  const h = importFixture(t, { initialized: () => ({ agentCapabilities, agentInfo: { version } }), save(state) { saved = state; } });
  const messages = importedHistory();
  const first = await started(h, messages, 1, h.settings);
  first.connection.chunk("done"); first.connection.finish();
  messages.push(await first.stream.result(), user("follow up"));
  h.bridge.settle();
  h.bridge.reset(); h.bridge.restore(saved);
  version = "1.5.14";
  const answer = await h.stream(messages, h.settings).result();
  assert.equal(answer.errorMessage, "Antigravity history import requires CLI 1.5.15 or later.");
  assert.equal(h.connections.length, 3);
  assert.equal(h.connections[2].prompts.length, 0);
  assert.equal(h.connections[2].closed, true);
  assert.deepEqual(readdirSync(h.root), ["antigravity-cli"]);
});

test("model changes retain the imported checkpoint version gate", async (t) => {
  let saved, version = "1.5.17";
  const h = importFixture(t, { initialized: () => ({ agentCapabilities, agentInfo: { version } }),
    save: state => { saved = state; return true; }, claim: () => true });
  const messages = importedHistory();
  const first = await started(h, messages, 1, h.settings);
  first.connection.chunk("done"); first.connection.finish();
  messages.push(await first.stream.result(), user("next"));
  h.bridge.settle();
  assert.equal(saved.imported, true);
  version = "1.5.14";
  const result = await h.bridge.streamSimple({ ...model, id: "another-model" },
    ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool], messages }), h.settings).result();
  assert.match(result.errorMessage, /requires CLI 1.5.15 or later/);
  assert.equal(h.connections.length, 3);
  assert.equal(h.connections[2].prompts.length, 0);
  assert.equal(h.databases.length, 1);
});

test("unknown import layout retains the new native session and fails without fallback", async (t) => {
  const h = importFixture(t, { badLayout: true });
  writeFileSync(join(h.root, "unrelated"), "keep");
  const answer = await h.stream(importedHistory(), h.settings).result();
  assert.equal(answer.errorMessage, "Antigravity history storage layout is unsupported.");
  assert.equal(h.connections.length, 1);
  assert.equal(h.connections[0].prompts.length, 0);
  assert.deepEqual(readdirSync(h.root), ["antigravity-cli", "unrelated"]);
  assert.equal(importedRows(h.databases[0]).length, 0);
});

test("error and aborted assistants are omitted consistently from imports and checkpoint accounting", async (t) => {
  let saved;
  const h = importFixture(t, { save: state => { saved = state; return true; }, claim: () => true });
  const omitted = [
    { role: "assistant", content: [], stopReason: "error", timestamp: 0 },
    { role: "assistant", content: [{ type: "text", text: "aborted partial" }], stopReason: "aborted", timestamp: 0 },
    { role: "assistant", content: [{ type: "toolCall", id: "unexecuted", name: "echo", arguments: { value: "never run" } }], stopReason: "error", timestamp: 0 },
  ];
  const messages = importedHistory();
  messages.splice(2, 0, ...omitted);
  const original = structuredClone(messages);
  const next = await started(h, messages, 1, h.settings);
  assert.deepEqual(importedRows(h.databases[0]).map(row => row.step_type), [14, 15]);
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "new request" }]);
  next.connection.chunk("done"); next.connection.finish();
  const answer = await next.stream.result();
  h.bridge.settle();
  assert.equal(saved.historyLength, 4);
  h.bridge.reset(); h.bridge.restore(saved);
  const resumed = await started(h, [...messages, answer, user("follow up")], 2, h.settings);
  assert.equal(resumed.connection.calls[0].method, "session/resume");
  assert.deepEqual(resumed.connection.prompts[0].params.prompt, [{ type: "text", text: "follow up" }]);
  resumed.connection.chunk("finished"); resumed.connection.finish();
  assert.equal((await resumed.stream.result()).stopReason, "stop");
  assert.deepEqual(messages, original);

  const empty = importFixture(t);
  const direct = await started(empty, [...omitted, user("fresh request")], 0, empty.settings);
  assert.equal(empty.databases.length, 0);
  assert.deepEqual(direct.connection.prompts[0].params.prompt, [{ type: "text", text: "fresh request" }]);
  direct.connection.chunk("done"); direct.connection.finish();
  assert.equal((await direct.stream.result()).stopReason, "stop");
});

test("session-close failure propagates without fallback after confirmed writer stop", async (t) => {
  const h = importFixture(t, { request(method) { if (method === "session/close") throw new Error("native close failed"); } });
  const result = await h.stream(importedHistory(), h.settings).result();
  assert.equal(result.errorMessage, "native close failed");
  assert.equal(h.connections.length, 1);
  assert.equal(h.connections[0].prompts.length, 0);
  assert.deepEqual(readdirSync(h.root), ["antigravity-cli"]);
  assert.equal(importedRows(h.databases[0]).length, 0);
});

test("native-root filesystem failures propagate before any connection or profile creation", { timeout: 3000 }, async (t) => {
  const h = importFixture(t);
  const file = join(h.root, "not-a-directory");
  writeFileSync(file, "keep");
  const result = await h.stream(importedHistory(), { env: { GEMINI_HOME: join(file, "child") } }).result();
  assert.match(result.errorMessage, /ENOTDIR/);
  assert.equal(h.connections.length, 0);
  assert.deepEqual(readdirSync(h.root), ["not-a-directory"]);
});

test("unreadable shared conversations stop import before creating a native session", { timeout: 3000, skip: process.getuid?.() === 0 }, async (t) => {
  const h = importFixture(t);
  const directory = join(h.root, "antigravity-cli", "conversations");
  mkdirSync(directory, { recursive: true });
  const sentinel = join(directory, "existing.db");
  writeFileSync(sentinel, "keep");
  chmodSync(directory, 0o000);
  try {
    const result = await h.stream(importedHistory(), h.settings).result();
    assert.match(result.errorMessage, /EACCES/);
    assert.equal(h.connections.length, 0);
  } finally { chmodSync(directory, 0o700); }
  assert.equal(readFileSync(sentinel, "utf8"), "keep");
});

test("history write failures roll back and retain the new native session without fallback", async (t) => {
  const h = importFixture(t, { failInsert: true, onImport: () => assert.fail("Failed writes must not notify") });
  const messages = importedHistory();
  messages[0].content = "x".repeat(185001);
  const result = await h.stream(messages, h.settings).result();
  assert.match(result.errorMessage, /CHECK constraint failed/);
  assert.equal(h.connections.length, 1);
  assert.equal(h.connections[0].prompts.length, 0);
  assert.deepEqual(readdirSync(h.root), ["antigravity-cli"]);
  assert.equal(importedRows(h.databases[0]).length, 0);
});

test("only a missing native session (-32002) on checkpoint resume falls back to importing Pi history", async (t) => {
  for (const code of [-32002, "-32002", -32603]) {
    let saved, stale;
    const h = importFixture(t, { save: state => { saved = state; return true; }, claim: () => true,
      request(method, params) {
        if (method === "session/resume" && params.sessionId === stale) throw Object.assign(new Error(`ACP request failed (${code})`), { code });
      } });
    const history = [user("hello")];
    const first = await started(h, history, 0, h.settings);
    first.connection.chunk("hi"); first.connection.finish();
    const answer = await first.stream.result();
    h.bridge.settle();
    stale = saved.sessionId;
    h.bridge.reset(); h.bridge.restore(saved);
    const messages = [...history, answer, user("again")];
    if (code === -32603) {
      const failed = await h.stream(messages, h.settings).result();
      assert.equal(failed.errorMessage, "ACP request failed (-32603)");
      assert.equal(h.connections.length, 2);
      assert.equal(h.databases.length, 0);
      continue;
    }
    const next = await started(h, messages, 3, h.settings);
    assert.equal(h.connections[1].calls[0].params.sessionId, stale);
    assert.equal(h.connections[1].closed, true);
    assert.equal(h.connections[2].profile.historyTarget, true);
    assert.equal(h.databases.length, 1);
    assert.equal(next.connection.calls[0].method, "session/resume");
    assert.notEqual(next.connection.sessionId, stale);
    assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "again" }]);
    next.connection.chunk("again"); next.connection.finish();
    assert.equal((await next.stream.result()).stopReason, "stop");
  }
});

test("failed worker resume retains imported resources without fallback or a parent-stop deletion", async (t) => {
  const h = importFixture(t, { request(method) { if (method === "session/resume") throw new Error("worker resume failed"); },
    onImport: () => assert.fail("Failed resumes must not notify") });
  const messages = importedHistory();
  messages[0].content = "x".repeat(185001);
  const result = await h.stream(messages, h.settings).result();
  assert.equal(result.errorMessage, "worker resume failed");
  assert.equal(h.connections.length, 2);
  assert.equal(h.connections[1].profile.historyTarget, undefined);
  assert.equal(h.connections[1].prompts.length, 0);
  assert.equal(importedRows(h.databases[0]).length, 3);
  assert.equal(readdirSync(h.root).length, 1);
});

test("unconfirmed writer stop neither writes nor deletes native resources nor falls back", async (t) => {
  const h = importFixture(t, { stopped: () => Promise.reject(new Error("writer stop unconfirmed")) });
  const result = await h.stream(importedHistory(), h.settings).result();
  assert.equal(result.errorMessage, "writer stop unconfirmed");
  assert.equal(h.connections.length, 1);
  assert.equal(h.connections[0].prompts.length, 0);
  assert.equal(importedRows(h.databases[0]).length, 0);
  assert.equal(readdirSync(h.root).length, 1);
});

test("branch reset during native writer stop aborts import without writing or fallback", async (t) => {
  const stopped = deferred();
  const h = importFixture(t, { stopped: () => stopped.promise });
  const stream = h.stream(importedHistory(), h.settings);
  await until(() => h.connections[0]?.closed);
  h.bridge.reset();
  assert.equal(importedRows(h.databases[0]).length, 0);
  stopped.resolve();
  assert.equal((await stream.result()).stopReason, "error");
  await tick();
  assert.deepEqual(readdirSync(h.root), ["antigravity-cli"]);
  assert.equal(importedRows(h.databases[0]).length, 0);
  assert.equal(h.connections.length, 1);
  assert.equal(h.connections[0].prompts.length, 0);
});

test("native final usage separates current occupancy from raw cumulative input and output", async (t) => {
  const h = harness(t, undefined, {}, { lastUsage: { index: 1, input: 2214, output: 10, cacheRead: 935, cacheWrite: 0 },
    generations: [{ index: 0, input: 2984, output: 71, cacheRead: 0, cacheWrite: 0 }, { index: 1, input: 2214, output: 10, cacheRead: 935, cacheWrite: 0 }] });
  const { stream, connection } = await started(h, [user("usage")]);
  connection.handlers.update({ sessionId: connection.sessionId, update: { sessionUpdate: "usage_update", used: 3159 } });
  connection.chunk("done");
  connection.finish({ stopReason: "end_turn", usage: {
    inputTokens: 5198, cachedReadTokens: 935, outputTokens: 81, thoughtTokens: 42, totalTokens: 6214,
  }, _meta: { quota: { token_count: { input_tokens: null, output_tokens: null } } } });
  const answer = await stream.result();
  assert.deepEqual([answer.usage.input, answer.usage.cacheRead, answer.usage.output, answer.usage.totalTokens], [2214, 935, 10, 3159]);
  assert.deepEqual(answer.usage.antigravity.raw, { input: 5198, output: 81, cacheRead: 935, cacheWrite: 0 });
  assert.deepEqual(answer.usage.antigravity.acp, { inputTokens: 5198, outputTokens: 81, cachedReadTokens: 935, cachedWriteTokens: null, thoughtTokens: 42, totalTokens: 6214 });
});

test("Pi compacts successful over-window occupancy without replaying the completed turn", async () => {
  const { AgentSession } = await jiti.import(join(PI_PACKAGE, "dist/core/agent-session.js"));
  for (const [used, expected] of [[256000, []], [256001, [{ reason: "threshold", willRetry: false }]],
    [256011, [{ reason: "overflow", willRetry: false }]]]) {
    const selected = { ...model, contextWindow: 256000 }, calls = [];
    const session = {
      model: selected,
      settingsManager: { getCompactionSettings: () => ({ enabled: true, reserveTokens: 0 }) },
      _modelForMessage: () => selected,
      _findPersistedMessageEntryId: () => undefined,
      sessionManager: { getBranch: () => [], buildSessionProjection: () => ({ entries: [] }) },
      _runAutoCompaction: async (reason, willRetry) => { calls.push({ reason, willRetry }); return false; },
    };
    const answer = { role: "assistant", provider: model.provider, model: model.id, stopReason: "stop", timestamp: 1,
      usage: { input: used - 935 - 10, cacheRead: 935, output: 10, cacheWrite: 0, totalTokens: used } };
    assert.equal(await AgentSession.prototype._checkCompaction.call(session, answer), false);
    assert.deepEqual(calls, expected);
  }
});

test("independent usage remains raw when Pi combines split-summary results", async (t) => {
  const h = harness(t, undefined, {}, { independent: true,
    lastUsage: { index: 0, input: 2214, output: 10, cacheRead: 935, cacheWrite: 0 } });
  const { stream, connection } = await started(h, [user("summary")]);
  connection.handlers.update({ sessionId: connection.sessionId, update: { sessionUpdate: "usage_update", used: 3159 } });
  connection.chunk("summary"); connection.finish();
  const answer = await stream.result();
  assert.deepEqual([answer.usage.input, answer.usage.output, answer.usage.cacheRead, answer.usage.totalTokens], [2214, 10, 935, 3159]);
  const { combineUsage } = await jiti.import(join(PI_PACKAGE, "dist/core/usage-totals.js"));
  const combined = combineUsage(answer.usage, answer.usage);
  assert.deepEqual([combined.input, combined.output, combined.cacheRead, combined.totalTokens], [4428, 20, 1870, 6318]);
  assert.equal(combined.antigravity, undefined);
});

test("native tool rounds report each generation once to Pi cache-miss detection", async (t) => {
  const toolRow = { index: 0, input: 106312, output: 1700, cacheRead: 0, cacheWrite: 0 };
  const hidden = { index: 1, input: 100, output: 2, cacheRead: 50, cacheWrite: 0 };
  const lastRow = { index: 2, input: 2874, output: 50, cacheRead: 106313, cacheWrite: 0 };
  const h = harness(t, undefined, {}, { toolUsage: toolRow, lastUsage: lastRow, generations: [toolRow, hidden, lastRow] });
  const messages = [user("two tools")], { stream, connection } = await started(h, messages);
  const replies = [connection.handlers.tool("echo", { value: "first" }), connection.handlers.tool("echo", { value: "second" })];
  const answers = [];
  let current = stream;
  for (let index = 0; index < 2; index++) {
    const answer = await current.result();
    answers.push(answer);
    messages.push(answer, toolResult(answer));
    current = h.stream(messages);
    await replies[index];
  }
  connection.handlers.update({ sessionId: connection.sessionId, update: { sessionUpdate: "usage_update", used: 109237 } });
  connection.chunk("done"); connection.finish();
  answers.push(await current.result());
  assert.deepEqual(answers.map(answer => [answer.usage.input, answer.usage.cacheRead, answer.usage.output, answer.usage.totalTokens]),
    [[106312, 0, 1700, 108012], [0, 0, 0, 0], [2874, 106313, 50, 109237]]);
  assert.deepEqual(answers.map(answer => answer.usage.antigravity.raw), [
    { input: 106312, output: 1700, cacheRead: 0, cacheWrite: 0 },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    { input: 2974, output: 52, cacheRead: 106363, cacheWrite: 0 },
  ]);
  const { collectCacheMisses } = await jiti.import(join(PI_PACKAGE, "dist/core/cache-stats.js"));
  const previous = { ...answers[2], usage: { ...answers[2].usage, input: 1600, cacheRead: 106000 } };
  const entries = [previous, ...answers].map(message => ({ type: "message", message }));
  assert.deepEqual([...collectCacheMisses(entries, { getModel: () => undefined }).values()].map(miss => miss.missedTokens), [106312]);
  assert.equal(connection.prompts.length, 1);
});

test("missing or stale used observations cannot publish an occupancy pair or retry", async (t) => {
  for (const phase of ["missing", "stale", "same-generation", "same-generation-new-update"]) {
    const failures = [];
    const h = harness(t, undefined, {}, { omitUsageUpdate: true, onContextFailure: (...args) => failures.push(args),
      ...(phase.startsWith("same-generation") ? { lastUsage: { index: 0, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } } : {}),
    });
    const messages = [user("usage")], first = await started(h, messages);
    let stream = first.stream;
    if (phase !== "missing") {
      first.connection.handlers.update({ sessionId: first.connection.sessionId, update: { sessionUpdate: "usage_update", used: 1 } });
      const reply = first.connection.handlers.tool("echo", { value: "done" });
      const answer = await stream.result();
      stream = h.stream([...messages, answer, toolResult(answer)]);
      await reply;
    }
    if (phase === "same-generation-new-update") first.connection.handlers.update({ sessionId: first.connection.sessionId, update: { sessionUpdate: "usage_update", used: 1 } });
    first.connection.chunk("done"); first.connection.finish();
    const answer = await stream.result();
    assert.equal(answer.stopReason, "error", phase);
    assert.equal(answer.errorMessage, "Antigravity could not verify this response. Send a new message to continue.", phase);
    assert.deepEqual(failures, [[`Antigravity turn not verified: ${phase === "missing" ? "no ACP usage update" : "stale ACP usage"}`]], phase);
    assert.equal(answer.usage.antigravity, undefined);
    assert.equal(ai.isRetryableAssistantError(answer), false);
    assert.equal(ai.isContextOverflow(answer, model.contextWindow), false);
    assert.equal(first.connection.prompts.length, 1);
  }
});

test("a trailing empty generation ends only a silent post-tool turn, after its context checks", async (t) => {
  const toolRow = { index: 0, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, emptyRow = { index: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const phase of ["silent", "text", "no-tool", "steer", "truncated", "over_budget"]) {
    const lastIntegrity = phase === "truncated" ? { status: "truncated", generationIndex: 1, reason: "max_token_limit" }
      : phase === "over_budget" ? { status: "over_budget", generationIndex: 1, reason: "estimated_over_max" } : undefined;
    const failures = [];
    const h = harness(t, undefined, {}, { omitUsageUpdate: true, lastIntegrity, onContextFailure: (...args) => failures.push(args), usageReader: () => ({
      beginPrompt() {}, observeContext() {},
      readTool: () => ({ ...toolRow, generationIndex: 0, totalTokens: 1, generations: [toolRow], contextIntegrity: { status: "intact" } }),
      readCompletion: () => ({ ...toolRow, generationIndex: 0, totalTokens: 1, generations: [toolRow, emptyRow], contextIntegrity: lastIntegrity ?? { status: "intact" }, trailingEmpty: true }),
    }) });
    const messages = [user("tool")], first = await started(h, messages);
    first.connection.handlers.update({ sessionId: first.connection.sessionId, update: { sessionUpdate: "usage_update", used: 1 } });
    let stream = first.stream;
    if (phase !== "no-tool") {
      const reply = first.connection.handlers.tool("echo", { value: "done" }), answer = await stream.result();
      stream = h.stream([...messages, answer, toolResult(answer), ...(phase === "steer" ? [user("steer")] : [])]);
      if (phase === "steer") { await until(() => first.connection.prompts.length === 2); first.connection.prompts[0].resolve({ stopReason: "end_turn" }); }
      await reply;
    }
    if (phase === "text") first.connection.chunk("done");
    first.connection.finish();
    const answer = await stream.result();
    if (phase === "silent") {
      assert.equal(answer.stopReason, "stop");
      assert.deepEqual(answer.content, []);
      assert.equal(answer.usage.totalTokens, 0);
      assert.deepEqual(answer.usage.antigravity.raw, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      assert.equal(first.connection.closed, false);
    } else if (lastIntegrity) {
      assert.equal(answer.stopReason, "error", phase);
      assert.equal(ai.isContextOverflow(answer, model.contextWindow), true, phase);
      assert.equal(first.connection.closed, true, phase);
    } else {
      assert.equal(answer.errorMessage, "Antigravity could not verify this response. Send a new message to continue.", phase);
      assert.deepEqual(failures, [["Antigravity turn not verified: trailing empty generation"]], phase);
      assert.equal(ai.isRetryableAssistantError(answer), false, phase);
      assert.equal(first.connection.closed, true, phase);
    }
  }
});

test("empty or invalid prompts fail before a native history import or prompt", async (t) => {
  for (const contents of [[""], ["", ""], [" \n"], [[{ type: "image", data: "", mimeType: "image/png" }]], [[{ type: "text", text: "look" }, { type: "image", data: "AAAA" }]],
    [[{ type: "text", text: "look" }, { type: "image", data: "not base64!", mimeType: "image/png" }]], [" ".repeat(185001)], ["x" + " ".repeat(185000)]]) {
    const h = importFixture(t), answer = await h.stream([...importedHistory().slice(0, -1), ...contents.map(user)], h.settings).result();
    assert.equal(answer.errorMessage, "Antigravity cannot send an empty or invalid prompt.");
    assert.equal(h.databases.length, 0);
    const live = harness(t), failed = await live.stream(contents.map(user)).result();
    assert.equal(failed.errorMessage, "Antigravity cannot send an empty or invalid prompt.");
    assert.equal(live.connections[0]?.prompts.length ?? 0, 0);
  }
});

test("unavailable native tool usage stops before delivering a Pi tool", async (t) => {
  const failures = [];
  const h = harness(t, undefined, {}, { onContextFailure: (...args) => failures.push(args), usageReader: () => ({ beginPrompt() {}, readTool() { throw Object.assign(new Error("Antigravity could not verify this response. Send a new message to continue."), { reason: "tool call not found in native trajectory" }); } }) });
  const { stream, connection } = await started(h, [user("tool")]);
  await assert.rejects(connection.handlers.tool("echo", { value: "side effect" }), /Antigravity could not verify this response/);
  const answer = await stream.result();
  assert.equal(answer.stopReason, "error");
  assert.equal(answer.errorMessage, "Antigravity could not verify this response. Send a new message to continue.");
  assert.deepEqual(failures, [["Antigravity turn not verified: tool call not found in native trajectory"]]);
  assert.equal(ai.isRetryableAssistantError(answer), false);
  assert.equal(ai.isContextOverflow(answer, model.contextWindow), false);
  assert.equal(answer.content.some(block => block.type === "toolCall"), false);
  assert.equal(connection.closed, true);
});

test("truncated request waits for shutdown before reporting recoverable overflow", { timeout: 3000 }, async (t) => {
  const stopped = deferred();
  const h = harness(t, undefined, {}, { toolIntegrity: { status: "truncated" }, stopped: () => stopped.promise });
  const { stream, connection } = await started(h, [user("tool")]);
  let settled = false;
  const result = stream.result().then(answer => { settled = true; return answer; });
  const rejected = assert.rejects(connection.handlers.tool("echo", { value: "side effect" }), /prompt is too long/);
  await until(() => connection.closed);
  await rejected;
  assert.equal(settled, false, "overflow must not be published before shutdown completes");
  connection.chunk("Late text");
  connection.finish();
  await tick();
  assert.equal(settled, false);
  stopped.resolve();
  const answer = await result;
  assert.equal(answer.stopReason, "error");
  assert.equal(ai.isContextOverflow(answer, model.contextWindow), true);
  assert.equal(ai.isRetryableAssistantError(answer), false);
  assert.deepEqual(answer.content, []);
  assert.equal(answer.usage.totalTokens, 1);
  assert.equal(connection.prompts.length, 1);
});

test("over-budget tool requests recover only after confirmed shutdown", async (t) => {
  for (const mode of ["confirmed", "unclosed", "aborted"]) {
    const controller = new AbortController(), stopped = deferred(), diagnostic = [];
    const h = harness(t, undefined, {}, {
      toolIntegrity: { status: "over_budget", generationIndex: 11, reason: "estimated_over_max" },
      onContextFailure: (...args) => diagnostic.push(args),
      stopped: (connection) => connection === h.connections[0] ? stopped.promise : Promise.resolve(),
    });
    const { stream, connection } = await started(h, [user("tool")], 0, { signal: controller.signal });
    const completion = stream.result();
    await assert.rejects(connection.handlers.tool("echo", {}), /Antigravity context window exceeded/);
    await until(() => connection.closed);
    assert.deepEqual(diagnostic, [["Antigravity context window exceeded.", {
      nativeSessionId: connection.sessionId, generationIndex: 11, reason: "estimated_over_max", phase: "tool",
    }]]);
    assert.deepEqual(connection.calls.slice(-2).map(call => call.method), ["session/cancel", "session/close"]);
    if (mode === "aborted") {
      controller.abort();
      await started(h, [user("new request")], 1);
      let resetFinished = false;
      const reset = h.bridge.reset().then(() => { resetFinished = true; });
      await tick();
      assert.equal(resetFinished, false, "reset must still wait for every detached process");
      stopped.resolve();
      await reset;
    } else if (mode === "unclosed") stopped.reject(new Error("shutdown failed")); else stopped.resolve();
    const answer = await completion;
    assert.equal(answer.stopReason, mode === "aborted" ? "aborted" : "error");
    assert.equal(answer.errorMessage, mode === "unclosed" ? "Antigravity ran out of context and could not close the session cleanly."
      : mode === "aborted" ? "Antigravity request aborted" : "Antigravity context window exceeded.");
    assert.equal(ai.isContextOverflow(answer, model.contextWindow), mode === "confirmed");
    assert.equal(ai.isRetryableAssistantError(answer), false);
    assert.deepEqual(answer.content, []);
  }
});

test("truncation requires original cancellation and session-close acknowledgements in order", async (t) => {
  const cancelled = deferred(), closed = deferred();
  const h = harness(t, undefined, {}, { toolIntegrity: { status: "truncated" },
    cancel(connection) { cancelled.promise.then(response => connection.prompts.at(-1).resolve(response)); },
    sessionClose: () => closed.promise,
  });
  const { stream, connection } = await started(h, [user("tool")]);
  let delivered = false, settled = false;
  const rejection = assert.rejects(connection.handlers.tool("echo", {}), /prompt is too long/).then(() => { delivered = true; });
  const result = stream.result().then(answer => { settled = true; return answer; });
  await tick();
  assert.equal(connection.calls.at(-1).method, "session/cancel");
  assert.equal(connection.closed, false);
  assert.equal(delivered, false);
  cancelled.resolve({ stopReason: "cancelled" });
  await until(() => connection.calls.at(-1).method === "session/close");
  assert.equal(connection.closed, false);
  assert.equal(settled, false);
  closed.resolve({});
  await rejection;
  const answer = await result;
  assert.equal(connection.closed, true);
  assert.equal(answer.stopReason, "error");
  assert.equal(ai.isContextOverflow(answer, model.contextWindow), true);
});

test("truncation with unconfirmed cancellation, session close, or shutdown stays aborted", async (t) => {
  for (const mode of ["capability", "cancel-send", "prompt-error", "wrong-terminal", "close-error", "close-malformed", "stopped-async", "stopped-sync"]) {
    const h = harness(t, mode === "capability" ? { agentCapabilities: { ...agentCapabilities, sessionCapabilities: {} } } : undefined, {}, {
      toolIntegrity: { status: "truncated" },
      cancel(connection) {
        if (mode === "cancel-send") throw new Error("cancel send failed");
        if (mode === "prompt-error") connection.prompts.at(-1).reject(new Error("local prompt rejection"));
        else connection.prompts.at(-1).resolve({ stopReason: mode === "wrong-terminal" ? "end_turn" : "cancelled" });
      },
      sessionClose() {
        if (mode === "close-error") return Promise.reject(new Error("close rejected"));
        return Promise.resolve(mode === "close-malformed" ? null : {});
      },
      stopped() {
        if (mode === "stopped-sync") throw new Error("shutdown failed");
        if (mode === "stopped-async") return Promise.reject(new Error("shutdown failed"));
        return Promise.resolve();
      },
    });
    const { stream, connection } = await started(h, [user("tool")]);
    await assert.rejects(connection.handlers.tool("echo", {}), /prompt is too long/);
    const answer = await stream.result();
    assert.equal(answer.stopReason, "error", mode);
    assert.equal(answer.errorMessage, "Antigravity context was truncated and the session could not be closed cleanly", mode);
    assert.equal(ai.isRetryableAssistantError(answer), false, mode);
    assert.equal(ai.isContextOverflow(answer, model.contextWindow), false, mode);
    assert.equal(connection.closed, true, mode);
    assert.deepEqual(answer.content, []);
  }
});

test("cancelled or superseded truncation cannot publish a late overflow", async (t) => {
  for (const supersede of [false, true]) {
    const stopped = deferred(), controller = new AbortController();
    const h = harness(t, undefined, {}, { toolIntegrity: { status: "truncated" }, stopped: () => stopped.promise });
    const { stream, connection } = await started(h, [user("tool")], 0, { signal: controller.signal });
    await assert.rejects(connection.handlers.tool("echo", {}), /prompt is too long/);
    await until(() => connection.closed);
    if (supersede) h.bridge.reset(); else controller.abort();
    const interrupted = await stream.result();
    assert.equal(interrupted.stopReason, supersede ? "error" : "aborted");
    assert.equal(ai.isContextOverflow(interrupted, model.contextWindow), false);
    const next = await started(h, [user("new request")], 1);
    stopped.resolve();
    await tick();
    assert.equal(next.connection.closed, false);
    next.connection.chunk("New answer"); next.connection.finish();
    const answer = await next.stream.result();
    assert.equal(answer.stopReason, "stop");
    assert.equal(answer.content[0].text, "New answer");
  }
});

test("overflow text without typed native truncation remains aborted", async (t) => {
  const failures = [];
  const h = harness(t, undefined, {}, { onContextFailure: (...args) => failures.push(args), usageReader: () => ({
    beginPrompt() {},
    observeContext() {},
    readTool() { throw new Error("Antigravity prompt is too long. Shorten the input or use another model."); },
  }) });
  const { stream, connection } = await started(h, [user("tool")]);
  await assert.rejects(connection.handlers.tool("echo", {}), /prompt is too long/);
  const answer = await stream.result();
  assert.equal(answer.stopReason, "error");
  assert.equal(answer.errorMessage, "Antigravity could not verify this response. Send a new message to continue.");
  assert.deepEqual(failures, [["Antigravity prompt is too long. Shorten the input or use another model."], ["Antigravity turn not verified: unconfirmed native error"]]);
  assert.equal(ai.isRetryableAssistantError(answer), false);
  assert.equal(ai.isContextOverflow(answer, model.contextWindow), false);
});

test("context loss at a later tool closes the session and reports a recoverable overflow", async (t) => {
  for (const status of ["truncated", "over_budget"]) {
    const options = {};
    const h = harness(t, undefined, {}, options);
    const messages = [user("tool")], { stream, connection } = await started(h, messages);
    const firstResult = connection.handlers.tool("echo", { value: "first" });
    const first = await stream.result();
    const next = h.stream([...messages, first, toolResult(first, "executed once")]);
    await firstResult;
    options.toolIntegrity = { status, generationIndex: 3, reason: status === "truncated" ? "max_token_limit" : "estimated_over_max" };
    await assert.rejects(connection.handlers.tool("echo", { value: "second" }), status === "truncated" ? /prompt is too long/ : /context window exceeded/);
    const answer = await next.result();
    assert.equal(answer.stopReason, "error");
    assert.equal(answer.errorMessage, status === "truncated"
      ? "Antigravity prompt is too long. Shorten the input or use another model." : "Antigravity context window exceeded.");
    assert.equal(ai.isRetryableAssistantError(answer), false);
    assert.equal(ai.isContextOverflow(answer, model.contextWindow), true);
    assert.equal(answer.content.some(block => block.type === "toolCall"), false);
    assert.deepEqual(connection.calls.slice(-2).map(call => call.method), ["session/cancel", "session/close"]);
    assert.equal(connection.closed, true);
    assert.equal(connection.prompts.length, 1);
  }
});

test("an overflow after tool delivery compacts once and continues from the last tool result without running a tool again", async (t) => {
  let integrity = { status: "over_budget", generationIndex: 4, reason: "estimated_over_max" };
  const h = importFixture(t, { lastIntegrity: () => integrity });
  const history = [user("use echo")], executed = [];
  const first = await started(h, history, 0, h.settings);
  const reply = first.connection.handlers.tool("echo", { value: "once" });
  const answer = await first.stream.result();
  executed.push(...answer.content.filter(block => block.type === "toolCall"));
  const result = toolResult(answer);
  const next = h.stream([...history, answer, result], h.settings);
  await reply;
  first.connection.chunk("partial"); first.connection.finish();
  const failure = await next.result();
  assert.equal(failure.errorMessage, "Antigravity context window exceeded.");
  assert.equal(ai.isContextOverflow(failure, model.contextWindow), true);
  assert.equal(first.connection.closed, true);
  // Pi's overflow recovery: compact, then continue from the context that ends at the tool result.
  integrity = undefined;
  await h.bridge.rebase();
  const compacted = [user("Summary of earlier work"), answer, result];
  const continued = await started(h, compacted, 2, h.settings);
  assert.equal(h.connections[1].profile.historyTarget, true);
  assert.equal(importedRows(h.databases[0]).length, 3);
  assert.deepEqual(continued.connection.prompts[0].params.prompt, [{ type: "text", text: "Continue from the tool result above." }]);
  continued.connection.chunk("finished"); continued.connection.finish();
  const reply2 = await continued.stream.result();
  assert.equal(reply2.stopReason, "stop");
  executed.push(...reply2.content.filter(block => block.type === "toolCall"));
  assert.equal(executed.length, 1);
  // Pi retries an overflow once: another one after the recovery stands.
  const { AgentSession } = await jiti.import(join(PI_PACKAGE, "dist/core/agent-session.js"));
  const calls = [];
  const session = {
    model, _overflowRecoveryAttempted: false,
    settingsManager: { getCompactionSettings: () => ({ enabled: true, reserveTokens: 0 }) },
    _modelForMessage: () => model, _findPersistedMessageEntryId: () => undefined,
    sessionManager: { getBranch: () => [], buildSessionProjection: () => ({ entries: [] }) },
    _omitRecoveryAttempt() {}, _emit() {}, async _emitSessionCompactFailed() {},
    _runAutoCompaction: async (reason, willRetry) => { calls.push({ reason, willRetry }); return true; },
  };
  assert.equal(await AgentSession.prototype._checkCompaction.call(session, failure), true);
  assert.equal(await AgentSession.prototype._checkCompaction.call(session, { ...failure, timestamp: failure.timestamp + 1 }), false);
  assert.deepEqual(calls, [{ reason: "overflow", willRetry: true }]);
});

test("unknown or truncated native context stops before a Pi tool can execute", async (t) => {
  for (const status of ["unknown", "truncated"]) {
    const h = harness(t, undefined, {}, { toolIntegrity: { status } });
    const { stream, connection } = await started(h, [user("tool")]);
    await assert.rejects(connection.handlers.tool("echo", { value: "side effect" }), status === "truncated" ? /prompt is too long/ : /Antigravity could not verify the conversation context\./);
    const answer = await stream.result();
    assert.equal(answer.stopReason, "error");
    assert.equal(answer.content.some(block => block.type === "toolCall"), false);
    assert.equal(answer.usage.totalTokens, 1, "retain measured usage despite integrity failure");
    assert.equal(ai.isRetryableAssistantError(answer), false);
    assert.equal(ai.isContextOverflow(answer, model.contextWindow), status === "truncated");
    assert.equal(connection.closed, true);
    assert.equal(connection.prompts.length, 1);
  }
});

test("late integrity failure closes cleanly on overflow, also after tool delivery", async (t) => {
  for (const status of ["unknown", "truncated", "over_budget"]) for (const mode of ["ordinary", "independent", "after-tool"]) {
    const h = harness(t, undefined, {}, { independent: mode === "independent", lastIntegrity: { status },
      cancel() { throw new Error("Antigravity has no active prompt to cancel"); } });
    const messages = [user("summary")], first = await started(h, messages);
    let stream = first.stream;
    if (mode === "after-tool") {
      const reply = first.connection.handlers.tool("echo", { value: "done" });
      const answer = await stream.result();
      stream = h.stream([...messages, answer, toolResult(answer)]);
      await reply;
    }
    first.connection.chunk("Visible answer"); first.connection.finish();
    const answer = await stream.result();
    const recoverable = status !== "unknown";
    assert.equal(answer.stopReason, "error", `${status}/${mode}`);
    if (status === "over_budget") assert.equal(answer.errorMessage, "Antigravity context window exceeded.");
    assert.equal(answer.content[0].text, "Visible answer");
    assert.ok(answer.usage.antigravity);
    assert.equal(ai.isRetryableAssistantError(answer), false);
    assert.equal(ai.isContextOverflow(answer, model.contextWindow), recoverable, `${status}/${mode}`);
    assert.equal(first.connection.calls.some(call => call.method === "session/cancel"), false, `${status}/${mode}`);
    assert.equal(first.connection.calls.some(call => call.method === "session/close"), recoverable, `${status}/${mode}`);
    assert.equal(first.connection.prompts.length, 1);
    assert.equal(h.connections.length, 1);
  }
});

test("native context is sampled during a prompt even without ACP usage updates", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let samples = 0;
  const h = harness(t, undefined, {}, { observeContext: () => samples++ });
  const { stream, connection } = await started(h, [user("wait")]);
  t.mock.timers.tick(250);
  assert.equal(samples, 1);
  connection.chunk("Done"); connection.finish();
  assert.equal((await stream.result()).stopReason, "stop");
  const settled = samples;
  t.mock.timers.tick(1000);
  assert.equal(samples, settled);
});

test("text and thinking chunks have balanced events and native usage is independent of quota", { timeout: 3000 }, async (t) => {
  const h = harness(t, { agentCapabilities: { ...agentCapabilities, promptCapabilities: undefined } }, {}, {
    lastUsage: { index: 0, input: 16, output: 10, cacheRead: 4, cacheWrite: 0 },
  });
  const { stream, connection } = await started(h, [user("hello")]);
  assert.deepEqual(connection.tools, [tool]);
  const session = connection.calls[0];
  assert.equal(session.method, "session/new");
  assert.equal(session.params.cwd, CUSTOM);
  assert.deepEqual(session.params.mcpServers, [connection.mcpServer]);
  assert.deepEqual(session.params._meta.antigravity.enabledTools, []);
  assert.match(session.params._meta.antigravity.systemPrompt.append, /Use Pi tools only\./);
  connection.chunk("ignored", "agent_message_chunk", "unrelated-session");
  connection.chunk("pl", "agent_thought_chunk"); connection.chunk("an", "agent_thought_chunk");
  connection.chunk("hello"); connection.chunk(" back");
  connection.finish({ stopReason: "end_turn", usage: { inputTokens: 16, outputTokens: 10, cachedReadTokens: 4, cachedWriteTokens: 0, thoughtTokens: 3 }, _meta: { quota: { token_count: { input_tokens: 20, output_tokens: 7 } } } });
  const answer = await stream.result();
  assert.equal(answer.stopReason, "stop");
  assert.deepEqual(answer.content, [{ type: "thinking", thinking: "plan" }, { type: "text", text: "hello back" }]);
  assert.deepEqual([answer.usage.input, answer.usage.output, answer.usage.cacheRead, answer.usage.cacheWrite, answer.usage.totalTokens], [16, 10, 4, 0, 30]);
  const events = []; for await (const event of stream) events.push(event.type);
  assert.deepEqual(events, ["start", "thinking_start", "thinking_delta", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_delta", "text_end", "done"]);
});

test("last valid prompt usage update sets occupancy without changing cumulative usage or leaking across prompts", async (t) => {
  const h = harness(t, undefined, {}, {
    lastUsage: used => ({ index: used === 17341 ? 1 : 0, input: used - (used === 17341 ? 120 : 5), output: used === 17341 ? 120 : 5, cacheRead: 0, cacheWrite: 0 }),
    generations: used => used === 17341 ? [
      { index: 0, input: 496586, output: 0, cacheRead: 0, cacheWrite: 0 },
      { index: 1, input: 17221, output: 120, cacheRead: 0, cacheWrite: 0 },
    ] : [{ index: 0, input: 20, output: 5, cacheRead: 0, cacheWrite: 0 }],
  }), history = [user("compact")];
  const { stream, connection } = await started(h, history);
  const update = (used, sessionId = connection.sessionId) => connection.handlers.update({ sessionId, update: { sessionUpdate: "usage_update", used, size: 1048576 } });
  update(496586); update(17341); update(999, "unrelated-session");
  for (const invalid of [0, -1, NaN, Infinity, "100", 1.5]) update(invalid);
  connection.chunk("compacted");
  connection.finish({ stopReason: "end_turn", usage: { inputTokens: 513807, outputTokens: 120, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 513927 } });
  const answer = await stream.result();
  assert.deepEqual([answer.usage.input, answer.usage.output, answer.usage.totalTokens], [17221, 120, 17341]);
  assert.deepEqual(answer.usage.antigravity.raw, { input: 513807, output: 120, cacheRead: 0, cacheWrite: 0 });
  update(800000);
  const next = h.stream([...history, answer, user("next")]);
  await until(() => connection.prompts.length === 2);
  connection.chunk("continued");
  connection.finish({ stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5 } });
  const continued = await next.result();
  assert.equal(continued.usage.totalTokens, 25);
  assert.equal(continued.usage.input, 20);
  assert.equal(continued.usage.output, 5);
});

test("Pi MCP routing uses exact guidance and a distinct zero-tool message", async (t) => {
  for (const hasTools of [true, false]) {
    const h = harness(t);
    const { stream, connection } = await started(h, [user("hello")], 0, hasTools ? {} : { toolChoice: "none" });
    const guidance = hasTools
      ? mcpGuidance([tool])
      : "No Pi tools are available for this request.";
    assert.equal(connection.calls[0].params._meta.antigravity.systemPrompt.append, guidance + "\n\nUse Pi tools only.");
    assert.deepEqual(connection.tools, hasTools ? [tool] : []);
    connection.chunk("done"); connection.finish();
    assert.equal((await stream.result()).stopReason, "stop");
  }
});

test("structured tool references are mapped without changing custom sections, user text or payload overrides", async (t) => {
  for (const override of [false, true]) {
    const h = harness(t);
    const input = "echo({ value: 'user text' })";
    const messages = [{ role: "system", content: "", timestamp: 0, toolsAdded: [tool, { ...tool, name: "mcp_pi_echo" }, { ...tool, name: "tool" }], sections: {
      tools: "- echo: Echo input\n- mcp_pi_echo: Another tool", rules: "Use echo to repeat text. Use echo tool to inspect. Prefer the echo tool over mcp_pi_echo tool. echo tool tool(input)", skills: "Call `echo`.", custom: "Use echo here.",
    } }, user(input)];
    const stream = h.bridge.streamSimple(model, { messages }, override
      ? { onPayload: payload => ({ ...payload, systemPrompt: "Use echo exactly." }) } : {});
    await until(() => h.connections[0]?.prompts.length > 0);
    const connection = h.connections[0];
    const prompt = connection.calls[0].params._meta.antigravity.systemPrompt.append;
    const pfx = `mcp_${mcpServerName(messages[0].toolsAdded)}_`;
    if (override) {
      assert.match(prompt, /Use echo exactly\./);
      assert.doesNotMatch(prompt, new RegExp(pfx + "echo"));
    } else {
      assert.ok(prompt.includes(`- ${pfx}echo: Echo input`));
      assert.ok(prompt.includes(`- ${pfx}mcp_pi_echo: Another tool`));
      assert.ok(prompt.includes(`Use ${pfx}echo to repeat text. Use ${pfx}echo tool to inspect. Prefer the ${pfx}echo tool over ${pfx}mcp_pi_echo tool. ${pfx}echo tool ${pfx}tool(input)`));
      assert.ok(prompt.includes(`Call \`${pfx}echo\`.`));
      assert.match(prompt, /Use echo here\./);
    }
    assert.deepEqual(connection.prompts[0].params.prompt, [{ type: "text", text: input }]);
    connection.chunk("done"); connection.finish();
    assert.equal((await stream.result()).stopReason, "stop");
  }
  const { rewriteToolReferences } = await jiti.import(join(CUSTOM, "core/system-prompt.ts"));
  assert.equal(rewriteToolReferences("Call the read tool(path)", new Map([["mcp_pi_read", "read"]])), "Call the mcp_pi_read tool(path)");
  assert.equal(rewriteToolReferences("Call the read tool(path)", new Map([["mcp__pi__read", "read"]])), "Call the mcp__pi__read tool(path)");
  assert.equal(rewriteToolReferences("Call the read tool(path)", new Map([["mcp_pi_read", "read"], ["mcp_pi_tool", "tool"]])), "Call the mcp_pi_read mcp_pi_tool(path)");
  assert.equal(rewriteToolReferences("Call the `read` tool tool(path).", new Map([["mcp_pi_read", "read"], ["mcp_pi_tool", "tool"]])), "Call the `mcp_pi_read` tool mcp_pi_tool(path).");
  assert.equal(rewriteToolReferences("Call the tool tool(path).", new Map([["mcp_pi_read", "read"], ["mcp_pi_tool", "tool"]])), "Call the tool mcp_pi_tool(path).");
  assert.equal(rewriteToolReferences("Use read tool-run(path).", new Map([["mcp_pi_read", "read"], ["mcp_pi_tool-run", "tool-run"]])), "Use mcp_pi_read mcp_pi_tool-run(path).");
  assert.equal(rewriteToolReferences("the read tool-run(path)", new Map([["mcp_pi_read", "read"], ["mcp_pi_tool-run", "tool-run"]])), "the read mcp_pi_tool-run(path)");
  assert.equal(rewriteToolReferences("Use read tool.run(path).", new Map([["mcp_pi_read", "read"], ["mcp_pi_tool.run", "tool.run"]])), "Use mcp_pi_read mcp_pi_tool.run(path).");
  assert.equal(rewriteToolReferences("Prefer the read tool/grep tool for inspection.", new Map([["mcp__pi__read", "read"], ["mcp__pi__grep", "grep"]])), "Prefer the mcp__pi__read tool/grep tool for inspection.");
  assert.equal(rewriteToolReferences("Use read tool/run(path).", new Map([["mcp_pi_read", "read"], ["mcp_pi_tool/run", "tool/run"]])), "Use mcp_pi_read mcp_pi_tool/run(path).");
  assert.equal(rewriteToolReferences("Prefer the read tool-based flow.", new Map([["mcp__pi__read", "read"]])), "Prefer the mcp__pi__read tool-based flow.");
});

test("Pi default sections are omitted while custom sections and opaque prompts remain exact", async (t) => {
  const preamble = "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";
  const docs = "<docs>\nPi documentation (read only when asked):\n- Main documentation: /synthetic/pi/README.md\n</docs>";
  for (const kind of ["default", "custom", "opaque"]) {
    const h = harness(t);
    const sections = {
      preamble: preamble + (kind === "custom" ? "\nKeep this custom identity." : ""),
      docs: docs + (kind === "custom" ? "\nKeep this custom guide." : ""),
      rules: "Use echo to repeat text.", custom: "Keep these project constraints.",
    };
    const system = { role: "system", timestamp: 0, toolsAdded: [tool],
      ...(kind === "opaque" ? { content: `${preamble}\n\n${docs}` } : { content: "", sections }) };
    const original = structuredClone(system);
    const stream = h.bridge.streamSimple(model, { messages: [system, user("hello")] }, {});
    await until(() => h.connections[0]?.prompts.length > 0);
    const connection = h.connections[0], append = connection.calls[0].params._meta.antigravity.systemPrompt.append;
    assert.match(append, /^Use only the Pi tools exposed through MCP\./);
    if (kind === "default") {
      assert.ok(!append.includes(preamble));
      assert.ok(!append.includes(docs));
    } else {
      assert.ok(append.includes(kind === "opaque" ? preamble : sections.preamble));
      assert.ok(append.includes(kind === "opaque" ? docs : sections.docs));
    }
    if (kind === "opaque") assert.equal(append.split("\n\n").slice(1).join("\n\n"), system.content);
    else {
      assert.ok(append.includes(`Use mcp_${mcpServerName([tool])}_echo to repeat text.`));
      assert.ok(append.includes(sections.custom));
    }
    assert.deepEqual(system, original);
    connection.chunk("done"); connection.finish();
    assert.equal((await stream.result()).stopReason, "stop");
  }
});

test("filtered system fingerprints reject old checkpoints and remain stable across default section deltas", async (t) => {
  let saved;
  const h = importFixture(t, { save: state => { saved = structuredClone(state); return true; }, claim: () => true });
  const system = { role: "system", content: "", timestamp: 0, toolsAdded: [tool], sections: {
    preamble: "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
    docs: "<docs>\nPi documentation (read only when asked):\n- Main documentation: /synthetic/pi/README.md\n</docs>",
    custom: "Keep these project constraints.",
  } };
  const messages = [system, user("first")];
  const firstStream = h.bridge.streamSimple(model, { messages }, h.settings);
  await until(() => h.connections[0]?.prompts.length > 0);
  const first = h.connections[0];
  first.chunk("first answer"); first.finish();
  messages.push(await firstStream.result());
  h.bridge.settle();
  const fingerprint = prompt => configFingerprint(prompt, h.settings.env, h.root);
  assert.equal(saved.configuration, fingerprint(system.sections.custom));
  const legacyConfiguration = fingerprint(ai.getSystemMessageText(system));
  assert.notEqual(saved.configuration, legacyConfiguration);
  h.bridge.reset(); h.bridge.restore({ ...saved, configuration: legacyConfiguration });
  messages.push(user("second"));
  const rebuiltStream = h.bridge.streamSimple(model, { messages }, h.settings);
  await until(() => h.connections[2]?.prompts.length > 0);
  const rebuilt = h.connections[2];
  assert.equal(h.connections[1].calls[0].method, "session/new");
  assert.equal(rebuilt.calls[0].method, "session/resume");
  assert.notEqual(rebuilt.sessionId, first.sessionId);
  rebuilt.chunk("second answer"); rebuilt.finish();
  messages.push(await rebuiltStream.result());
  h.bridge.settle();
  assert.equal(saved.configuration, fingerprint(system.sections.custom));
  h.bridge.reset(); h.bridge.restore(saved);
  messages.push({ role: "system", content: "", timestamp: 1, sections: {
    preamble: null,
    docs: "<docs>\nPi documentation (read only when asked):\n- Main documentation: /synthetic/new-pi/README.md\n</docs>",
  } }, user("third"));
  const resumedStream = h.bridge.streamSimple(model, { messages }, h.settings);
  await until(() => h.connections[3]?.prompts.length > 0);
  const resumed = h.connections[3];
  assert.equal(resumed.calls[0].method, "session/resume");
  assert.equal(resumed.sessionId, rebuilt.sessionId);
  assert.equal(h.databases.length, 1);
  assert.equal(resumed.calls[0].params._meta.antigravity.systemPrompt.append, `${mcpGuidance([tool])}\n\n${system.sections.custom}`);
  assert.deepEqual(resumed.prompts[0].params.prompt, [{ type: "text", text: "third" }]);
  resumed.chunk("done"); resumed.finish();
  assert.equal((await resumedStream.result()).stopReason, "stop");
});

test("a thinking-only or empty ACP completion ends normally without resetting", async (t) => {
  for (const thinking of [false, true]) {
    const h = harness(t), { stream, connection } = await started(h, [user("hello")]);
    if (thinking) connection.chunk("planning", "agent_thought_chunk");
    connection.finish();
    const answer = await stream.result();
    assert.equal(answer.stopReason, "stop");
    assert.equal(connection.closed, false);
  }
});

test("a prompt at the text budget can continue without counting prior history again", { timeout: 3000 }, async (t) => {
  const h = harness(t), history = [user("x".repeat(185_000))];
  const { stream, connection } = await started(h, history);
  connection.chunk("answer"); connection.finish();
  const answer = await stream.result();
  const blocks = [{ type: "text", text: "next" }, { type: "text", text: "part" }];
  const second = h.stream([...history, answer, user(blocks), user("last")]);
  await until(() => connection.prompts.length === 2);
  assert.equal(h.connections.length, 1);
  assert.equal(connection.calls.filter((call) => call.method === "session/new").length, 1);
  assert.deepEqual(connection.prompts[1].params, { sessionId: "session-1", prompt: [
    ...blocks, { type: "text", text: "\n\n" }, { type: "text", text: "last" },
  ] });
  connection.chunk("done"); connection.finish();
  assert.equal((await second.result()).stopReason, "stop");
});

test("completed history resumes with fresh MCP and explicit model/thinking selection", async (t) => {
  let saved;
  const h = harness(t, undefined, { configOptions: [
    { id: "model", category: "model" }, { id: "thinking_level", category: "thought_level", options: [{ value: "low" }, { value: "high" }] },
  ] }, { save: state => { saved = structuredClone(state); }, claim: () => { saved = undefined; return true; } });
  const history = [user("x".repeat(185_000))];
  const first = await started(h, history, 0, { reasoning: "low" });
  first.connection.chunk("answer"); first.connection.finish();
  history.push(await first.stream.result());
  h.bridge.settle();
  assert.ok(saved);
  h.bridge.reset(); h.bridge.restore(saved);
  const next = await started(h, [...history, user("next")], 1, { reasoning: "high" });
  const setup = next.connection.calls.slice(0, next.connection.calls.findIndex(call => call.method === "session/prompt"));
  assert.equal(setup[0].method, "session/resume");
  assert.equal(next.connection.calls[0].params.sessionId, "session-1");
  assert.deepEqual(next.connection.calls[0].params.mcpServers, [next.connection.mcpServer]);
  assert.notEqual(next.connection.mcpServer.url, first.connection.mcpServer.url);
  assert.equal(setup.find(call => call.params.configId === "model").params.value, model.id);
  assert.equal(setup.find(call => call.params.configId === "thinking_level").params.value, "high");
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "next" }]);
  assert.equal(saved, undefined);
  next.connection.chunk("continued"); next.connection.finish();
  assert.equal((await next.stream.result()).stopReason, "stop");
});

test("legacy default-agent checkpoint configuration never resumes under the Pi agent", async (t) => {
  let saved;
  const h = importFixture(t, { save: state => { saved = structuredClone(state); } });
  const history = [user("legacy history")];
  const first = await started(h, history, 0, h.settings);
  first.connection.chunk("answer"); first.connection.finish();
  history.push(await first.stream.result());
  h.bridge.settle();
  const legacyConfiguration = createHash("sha256").update(JSON.stringify(["pi", CUSTOM, "Use Pi tools only.", [tool], undefined])).digest("hex");
  assert.notEqual(saved.configuration, legacyConfiguration);
  h.bridge.reset(); h.bridge.restore({ ...saved, configuration: legacyConfiguration });
  const next = await started(h, [...history, user("next")], 2, h.settings);
  assert.equal(h.connections[1].calls[0].method, "session/new");
  assert.equal(next.connection.calls[0].method, "session/resume");
  assert.notEqual(next.connection.sessionId, first.connection.sessionId);
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "next" }]);
  next.connection.chunk("done"); next.connection.finish();
  assert.equal((await next.stream.result()).stopReason, "stop");
});

test("a shared checkpoint is consumed once, including by its original live bridge", async (t) => {
  let saved;
  const options = {
    save(state) { saved = structuredClone(state); return true; },
    claim(state) {
      const accepted = JSON.stringify(saved) === JSON.stringify(state);
      saved = undefined;
      return accepted;
    },
  };
  const first = importFixture(t, options), history = [user("first")];
  const original = await started(first, history, 0, first.settings);
  original.connection.chunk("answer"); original.connection.finish();
  history.push(await original.stream.result());
  first.bridge.settle();
  const connecting = deferred();
  const other = harness(t, undefined, {}, { ...options, connectionReady: () => connecting.promise });
  other.bridge.restore(saved);
  const resumedPromise = started(other, [...history, user("other")], 0, first.settings);
  await until(() => other.connections.length === 1);
  other.bridge.settle();
  assert.equal(saved, undefined);
  connecting.resolve();
  const resumed = await resumedPromise;
  assert.equal(resumed.connection.calls[0].method, "session/resume");
  first.bridge.settle();
  assert.equal(saved, undefined);
  const replaced = await started(first, [...history, user("original")], 2, first.settings);
  assert.equal(first.connections[1].calls[0].method, "session/new");
  assert.equal(replaced.connection.calls[0].method, "session/resume");
  assert.notEqual(replaced.connection.sessionId, original.connection.sessionId);
  assert.equal(original.connection.closed, true);
  for (const turn of [resumed, replaced]) {
    turn.connection.chunk("done"); turn.connection.finish();
    assert.equal((await turn.stream.result()).stopReason, "stop");
  }
});

test("changed history uses a new session and failed prompts discard the checkpoint", async (t) => {
  let saved;
  const h = importFixture(t, { save: state => { saved = structuredClone(state); }, claim: () => { saved = undefined; return true; } });
  const first = await started(h, [user("first")], 0, h.settings);
  first.connection.chunk("answer"); first.connection.finish();
  const answer = await first.stream.result();
  h.bridge.settle();
  h.bridge.reset(); h.bridge.restore(saved);
  const next = await started(h, [user("edited"), answer, user("next")], 2, h.settings);
  assert.equal(h.connections[1].calls[0].method, "session/new");
  assert.equal(next.connection.calls[0].method, "session/resume");
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "next" }]);
  assert.equal(saved, undefined);
  next.connection.prompts[0].reject(new Error("Connection lost after sending"));
  assert.equal((await next.stream.result()).stopReason, "error");
  h.bridge.settle();
  assert.equal(saved, undefined);
  assert.equal(h.connections.length, 3);
  assert.equal(next.connection.prompts.length, 1);
});

test("full calibrated windows admit ASCII and Chinese input without subtracting reserve twice", { timeout: 10000 }, async (t) => {
  const { SettingsManager } = await jiti.import(join(PI_PACKAGE, "dist/index.js"));
  const { catalogModel } = await jiti.import(join(CUSTOM, "core/catalog.ts"));
  const systemTokens = estimateMessageTokens({ role: "system", content: mcpGuidance([tool]) + "\n\nUse Pi tools only.",
    toolsAdded: [{ ...tool, name: `mcp_${mcpServerName([tool])}_echo` }], timestamp: 0 });
  for (const id of ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"]) for (const unit of ["x", "汉字🧪"]) {
    const selected = { ...model, id, contextWindow: catalogModel(id).contextWindow };
    assert.equal(SettingsManager.inMemory({}).getCompactionSettings(selected).reserveTokens, 16384);
    const text = fitInputBudget(unit, selected.contextWindow - systemTokens);
    const h = importFixture(t, { independent: unit !== "x" });
    const input = value => ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool], messages: [user(value)] });
    const { answer, active } = await finishAdmission(h, selected, input(text));
    assert.equal(answer.stopReason, "stop");
    const chunks = [...importedRows(h.databases[0]).map(row => nativeField(row.step_payload, 19, 2).toString()), active.prompts[0].params.prompt[0].text];
    assert.equal(chunks.join(""), text);
    const rejected = importFixture(t, { independent: unit !== "x" });
    const { answer: over } = await finishAdmission(rejected, selected, input(text + "x"));
    assert.equal(over.errorMessage, "Antigravity prompt is too long. Shorten the input or use another model.");
    assert.equal(ai.isContextOverflow(over), true);
    assert.equal(rejected.connections.length, 0);
    assert.equal(rejected.databases.length, 0);
  }
});

test("non-ASCII admission counts Unicode code points once and preserves mixed text", async (t) => {
  const systemTokens = estimateMessageTokens({ role: "system", content: "No Pi tools are available for this request.", timestamp: 0 });
  for (const [text, tokens] of [["🧪".repeat(1000), 1000], ["𠀀".repeat(1000), 1000], ["a".repeat(4588) + "汉".repeat(9889), 11200]]) {
    assert.equal(textInputTokens(text), tokens);
    for (const overflow of [false, true]) {
      const h = importFixture(t);
      const input = ai.normalizeContext({ messages: [user(text)] });
      const original = structuredClone(input);
      const { answer, active } = await finishAdmission(h, { ...model, contextWindow: systemTokens + tokens - Number(overflow) }, input);
      assert.deepEqual(input, original);
      if (overflow) {
        assert.equal(ai.isContextOverflow(answer), true);
        assert.equal(h.connections.length, 0);
      } else {
        assert.equal(answer.stopReason, "stop");
        assert.deepEqual(active.prompts[0].params.prompt, [{ type: "text", text }]);
      }
    }
  }
});

test("non-ASCII system, schema and tool arguments keep JSON keys and separate message rounding", async (t) => {
  const systemPrompt = "系统🧪xyz";
  const declaration = { ...tool, description: "工具𠀀", parameters: { type: "object", properties: {
    "甲": { type: "string", description: "一" }, "乙": { type: "string", description: "二" },
  } } };
  const args = { "甲": "𠀀", "乙": "🙂", nested: { "甲": 1, "乙": 2 } };
  const call = { role: "assistant", content: [{ type: "text", text: "说明🧪" }, { type: "toolCall", id: "past", name: "echo", arguments: args }], stopReason: "toolUse", timestamp: 0 };
  const result = toolResult("past", "结果𠀀");
  const current = [{ type: "text", text: "总结🙂" }, { type: "image", mimeType: "image/png", data: "AA==" }];
  const input = ai.normalizeContext({ systemPrompt, tools: [declaration], messages: [user("prior"), call, result, user(current)] });
  const original = structuredClone(input);
  const declServer = mcpServerName([declaration]), declName = `mcp_${declServer}_echo`;
  const systemText = mcpGuidance([declaration]) + "\n\n" + systemPrompt;
  const schemaText = JSON.stringify([{ ...declaration, name: declName }]);
  const budget = textInputTokens(systemText) + textInputTokens(schemaText) + textInputTokens("prior")
    + textInputTokens("说明🧪" + declName + JSON.stringify(args)) + textInputTokens("结果𠀀")
    + estimateMessageTokens(user([{ type: "text", text: "" }, current[1]])) + 3;
  for (const overflow of [false, true]) {
    const h = importFixture(t, { independent: true });
    const { answer, active } = await finishAdmission(h, { ...model, contextWindow: budget - Number(overflow) }, input);
    assert.deepEqual(input, original);
    if (overflow) {
      assert.equal(ai.isContextOverflow(answer), true);
      assert.equal(h.connections.length, 0);
      assert.equal(h.databases.length, 0);
    } else {
      assert.equal(answer.stopReason, "stop");
      assert.deepEqual(active.prompts[0].params.prompt, current);
      const row = importedRows(h.databases[0]).find(row => row.step_type === 15);
      assert.deepEqual(JSON.parse(nativeField(row.step_payload, 20, 7, 3).toString()), args);
      assert.ok(active.calls[0].params._meta.antigravity.systemPrompt.append.endsWith(systemPrompt));
    }
  }
});

test("summary admission counts bounded tool results, image placeholders and native error framing rather than old usage", { timeout: 10000 }, async (t) => {
  const { boundedToolResultText } = await jiti.import(join(CUSTOM, "core/history.ts"));
  const selected = { ...model, contextWindow: 256000 };
  const call = { role: "assistant", content: [{ type: "toolCall", id: "past", name: "echo", arguments: { value: "past" } }], stopReason: "toolUse", usage: { totalTokens: 999999999 }, timestamp: 0 };
  const result = { role: "toolResult", toolCallId: "past", toolName: "echo", isError: true,
    content: [{ type: "text", text: "r".repeat(1000000) }, { type: "image", mimeType: "image/png", data: "AA==" }], timestamp: 0 };
  const echoName = `mcp_${mcpServerName([tool])}_echo`;
  const system = { role: "system", content: mcpGuidance([tool]) + "\n\nUse Pi tools only.",
    toolsAdded: [{ ...tool, name: echoName }], timestamp: 0 };
  const fixed = estimateMessageTokens(system) + estimateMessageTokens({ ...call, content: [{ ...call.content[0], name: echoName }] })
    + estimateMessageTokens({ ...result, content: [{ type: "text", text: "Encountered error in tool execution: " + boundedToolResultText(result.content[0].text + "\n[Pi omitted an image]", true) }] })
    + estimateMessageTokens(user("Write the summary now."));
  const messages = [user(fitInputBudget("p", selected.contextWindow - fixed)), call, result, user("Write the summary now.")];
  const h = importFixture(t, { independent: true });
  const input = () => ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool], messages });
  const stream = h.bridge.streamSimple(selected, input(), h.settings);
  await until(() => h.connections[1]?.prompts.length);
  h.connections[1].chunk("Summary"); h.connections[1].finish();
  assert.equal((await stream.result()).stopReason, "stop");
  messages[0].content += "x";
  const over = await h.bridge.streamSimple(selected, input(), h.settings).result();
  assert.equal(ai.isContextOverflow(over), true);
  assert.equal(h.connections[1].prompts.length, 1);
});

// Formerly reported as a failure after tool delivery, not retried: an overflow is one, which Pi compacts, then the bridge
// continues from the tool result without running a tool again.
test("an overflow after tool delivery, in the bridge's own check or the prompt request, is compacted and continued", async (t) => {
  for (const where of ["own check", "prompt request"]) {
    const h = importFixture(t), messages = [user("tool")];
    const { stream, connection } = await started(h, messages, 0, h.settings);
    const reply = connection.handlers.tool("echo", { value: "done" });
    const answer = await stream.result();
    const rejected = assert.rejects(reply, /prompt is too long/);
    const result = toolResult(answer);
    if (where === "prompt request") connection.prompts[0].reject(new Error("Antigravity prompt is too long. Shorten the input or use another model."));
    const failed = await h.bridge.streamSimple(where === "own check" ? { ...model, contextWindow: 10 } : model,
      ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool], messages: [...messages, answer, result] }), h.settings).result();
    await rejected;
    assert.equal(failed.stopReason, "error", where);
    assert.equal(failed.errorMessage, "Antigravity prompt is too long. Shorten the input or use another model.", where);
    assert.equal(ai.isContextOverflow(failed), true, where);
    assert.equal(connection.prompts.length, 1, where);
    assert.equal(connection.closed, true, where);
    // Pi's overflow recovery: compact, then continue from the context that ends at the tool result.
    await h.bridge.rebase();
    const continued = await started(h, [user("Summary of earlier work"), answer, result], 2, h.settings);
    assert.deepEqual(continued.connection.prompts[0].params.prompt, [{ type: "text", text: "Continue from the tool result above." }], where);
    continued.connection.chunk("finished"); continued.connection.finish();
    const final = await continued.stream.result();
    assert.equal(final.stopReason, "stop", where);
    assert.equal(final.content.some(block => block.type === "toolCall"), false, where);
  }
});

test("oversized mixed images and full-history overflow fail before opening a target", async (t) => {
  for (const independent of [false, true]) for (const messages of [
    [user([{ type: "text", text: "x".repeat(185001) }, { type: "image", mimeType: "image/png", data: "AA==" }])],
    [user("x".repeat(185000)), { role: "assistant", content: [{ type: "text", text: "y".repeat(model.contextWindow * 4) }], stopReason: "stop" }, user("z".repeat(185001))],
    [user("x".repeat(model.contextWindow * 4 + 1))],
  ]) {
    const h = importFixture(t, { independent });
    const answer = await h.stream(messages, h.settings).result();
    assert.equal(answer.stopReason, "error");
    assert.equal(answer.errorMessage, "Antigravity prompt is too long. Shorten the input or use another model.");
    assert.equal(ai.isContextOverflow(answer), true);
    assert.equal(ai.isRetryableAssistantError(answer), false);
    assert.equal(h.connections.length, 0);
    assert.equal(h.databases.length, 0);
  }
});

test("policy changes import history into a new session and send only the user suffix", { timeout: 3000 }, async (t) => {
  const h = importFixture(t), history = [user("first")];
  const { stream, connection } = await started(h, history, 0, h.settings);
  connection.chunk("answer"); connection.finish();
  const messages = [...history, await stream.result(), user("next")];
  const next = await started(h, messages, 2, h.settings, "Require approval.");
  assert.equal(connection.closed, true);
  assert.match(next.connection.calls[0].params._meta.antigravity.systemPrompt.append, /Require approval\./);
  const prompt = next.connection.prompts[0].params.prompt;
  assert.equal(next.connection.calls[0].method, "session/resume");
  assert.equal(importedRows(h.databases[0]).length, 2);
  assert.deepEqual(prompt, [{ type: "text", text: "next" }]);
  next.connection.chunk("continued"); next.connection.finish();
  assert.equal((await next.stream.result()).stopReason, "stop");
});

test("unimportable history fails explicitly before opening a connection", async (t) => {
  for (const kind of ["owner", "root", "assistant", "toolResult"]) {
    const h = importFixture(t, kind === "owner" ? { piSessionId: () => undefined } : {});
    const messages = importedHistory();
    let expected;
    if (kind === "owner") expected = "Antigravity history import requires a Pi session ID.";
    else if (kind === "root") expected = "Antigravity history storage is unavailable.";
    else if (kind === "assistant") {
      messages.pop();
      expected = "Antigravity cannot import this history. Compact with another model or start a new conversation.";
    } else {
      messages.push(toolResult("orphan"));
      expected = "Antigravity cannot resume from a tool result. Send a new message to continue.";
    }
    const settings = kind === "root" ? { env: { GEMINI_HOME: join(h.root, "missing") } } : h.settings;
    const answer = await h.stream(messages, settings).result();
    assert.equal(answer.errorMessage, expected, kind);
    assert.equal(h.connections.length, 0, kind);
    assert.equal(h.databases.length, 0, kind);
  }
});

test("a terminal prompt during the tool gap rejects all parked calls and cannot reset its successor", { timeout: 3000 }, async (t) => {
  for (const stopReason of ["cancelled", "end_turn"]) {
    const h = harness(t), first = await started(h, [user("tool")]);
    const pending = first.connection.handlers.tool("echo", { value: "first" }).then(() => null, error => error);
    const extra = first.connection.handlers.tool("echo", { value: "second" }).then(() => null, error => error);
    assert.equal((await first.stream.result()).stopReason, "toolUse");
    first.connection.finish({ stopReason });
    await tick(); await tick();
    assert.equal(first.connection.closed, true);
    assert.match((await pending).message, /cancelled|pending/);
    assert.match((await extra).message, /cancelled|pending/);
    h.bridge.settle();
    const next = await started(h, [user("fresh")], 1);
    first.connection.chunk("stale");
    first.connection.finish({ stopReason: "cancelled" });
    next.connection.chunk("fresh"); next.connection.finish();
    assert.deepEqual((await next.stream.result()).content, [{ type: "text", text: "fresh" }]);
  }
});

test("a parked MCP request emits a Pi tool call and resumes only with its transcript result", { timeout: 3000 }, async (t) => {
  const h = harness(t), history = [user("use echo")];
  const { stream, connection } = await started(h, history, 0, { timeoutMs: 80 });
  assert.equal(connection.prompts[0].settings?.timeoutMs, 80);
  connection.chunk("before "); connection.chunk("tool");
  let released = false;
  const pending = connection.handlers.tool("echo", { value: "hello" }).then((value) => { released = true; return value; });
  const answer = await stream.result();
  assert.equal(answer.stopReason, "toolUse");
  assert.equal(answer.usage.totalTokens, 1);
  connection.handlers.update({ sessionId: connection.sessionId, update: { sessionUpdate: "usage_update", used: 23 } });
  assert.equal(released, false);
  assert.deepEqual(answer.content[0], { type: "text", text: "before tool" });
  const call = answer.content[1];
  assert.ok(typeof call.id === "string" && call.id.length > 0);
  assert.deepEqual({ ...call, id: "fixture" }, { type: "toolCall", id: "fixture", name: "echo", arguments: { value: "hello" } });
  const events = []; for await (const event of stream) events.push(event.type);
  assert.deepEqual(events, ["start", "text_start", "text_delta", "text_delta", "text_end", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
  const result = toolResult(call.id, "echoed");
  const next = h.stream([...history, answer, result], { timeoutMs: 120 });
  assert.deepEqual(await pending, { content: result.content, isError: false });
  assert.deepEqual(connection.watchdogs, [{ sessionId: "session-1", settings: { timeoutMs: 120 } }]);
  assert.equal(h.connections.length, 1);
  assert.equal(connection.prompts.length, 1);
  connection.chunk("finished"); connection.finish();
  const final = await next.result();
  assert.equal(final.stopReason, "stop");
  const independentFailure = await h.stream([...history, answer, result, final, user("next")], {
    onPayload: () => { throw new Error("503 overloaded"); },
  }).result();
  assert.equal(independentFailure.stopReason, "error");
  assert.equal(ai.isRetryableAssistantError(independentFailure), true);
  assert.deepEqual(final.content, [{ type: "text", text: "finished" }]);
  assert.equal(final.usage.totalTokens, 23);
  assert.equal(final.usage.input + final.usage.cacheRead, 23);
});

test("steering in a tool gap hands the native turn over before releasing the real result once", { timeout: 3000 }, async (t) => {
  const h = harness(t), history = [user("use echo")];
  const { stream, connection } = await started(h, history);
  let released = false;
  const pending = connection.handlers.tool("echo", { value: "hello" }).then(value => { released = true; return value; });
  const answer = await stream.result();
  const result = toolResult(answer, "echoed");
  const next = h.stream([...history, answer, result, user("steer one"), user("steer two")]);
  await until(() => connection.prompts.length === 2);
  assert.equal(connection.prompts[1].params.sessionId, connection.prompts[0].params.sessionId);
  assert.match(connection.prompts[1].params.prompt.map(block => block.text).join(""), /steer one[\s\S]*steer two/);
  connection.chunk("stale");
  await tick();
  assert.equal(released, false);
  connection.prompts[0].resolve({ stopReason: "end_turn" });
  assert.deepEqual(await pending, { content: result.content, isError: false });
  connection.handlers.update({ sessionId: connection.sessionId, update: { sessionUpdate: "usage_update", used: 30 } });
  connection.chunk("steered"); connection.finish();
  const final = await next.result();
  assert.equal(final.stopReason, "stop");
  assert.deepEqual(final.content, [{ type: "text", text: "steered" }]);
  assert.equal(final.usage.totalTokens, 30);
  assert.deepEqual(final.usage.antigravity.raw, { input: 30, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(connection.closed, false);
  assert.equal(h.connections.length, 1);
  assert.deepEqual(connection.calls.filter(call => call.method === "session/new").length, 1);
});

test("wait timeouts for agent and program are clamped to 150s, their 300s default too, without altering run or short waits", { timeout: 3000 }, async (t) => {
  for (const [name, args, expected] of [
    ["agent", { action: "wait", timeout: 600 }, { action: "wait", timeout: 150 }],
    ["program", { action: "wait", timeout: 300 }, { action: "wait", timeout: 150 }],
    ["program", { action: "run", code: "1", timeout: 300 }, { action: "run", timeout: 300, code: "1" }],
    ["agent", { action: "wait", timeout: 120 }, { action: "wait", timeout: 120 }],
    ["agent", { action: "wait" }, { action: "wait", timeout: 150 }],
    ["program", { action: "wait", id: "p1" }, { action: "wait", id: "p1", timeout: 150 }],
  ]) {
    const h = harness(t);
    const { stream, connection } = await started(h, [user("wait")]);
    const pending = connection.handlers.tool(name, args);
    const answer = await stream.result();
    assert.equal(answer.stopReason, "toolUse");
    assert.deepEqual(answer.content[0].arguments, expected);
    const next = h.stream([user("wait"), answer, toolResult(answer, "ok", { toolName: name })]);
    assert.deepEqual(await pending, { content: [{ type: "text", text: "ok" }], isError: false });
    await finishTurn({ stream: next, connection });
  }
});

const MCP_LIMIT_TEXT = "Antigravity stopped waiting for this tool after 3 minutes and never saw its result. Check its effects before retrying.";

// agy gives up on an MCP tool call after 3 minutes and goes on without its result: the bridge ends the native turn then,
// and when Pi sends the tool's result, which ran on, imports the history into a new native session and continues from
// that result, as after a compaction; nothing runs twice.
async function outlived(t, h, { value = "slow", messages = [user("use echo")], index = 0 } = {}) {
  const abandoned = new AbortController();
  const first = await started(h, messages, index, h.settings);
  const pending = first.connection.handlers.tool("echo", { value }, abandoned.signal).catch((error) => error);
  const answer = await first.stream.result();
  assert.equal(answer.stopReason, "toolUse");
  t.mock.timers.tick(180_000);
  abandoned.abort();
  await tick();
  assert.equal(first.connection.closed, true, "the native turn ends at the limit");
  assert.ok(await pending instanceof Error);
  return { ...first, answer, history: [...messages, answer] };
}
const CONTINUE = [{ type: "text", text: "Continue from the tool result above." }];

test("a tool result after agy's 3-minute limit continues the turn from it in a new native session", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = importFixture(t);
  const { connection, answer, history } = await outlived(t, h);
  const next = await started(h, [...history, toolResult(answer, "done after 650s")], 2, h.settings);
  assert.equal(h.connections[1].profile.historyTarget, true);
  assert.ok(importedRows(h.databases[0]).some((row) => row.step_type === 132 && Buffer.from(row.step_payload).includes("done after 650s")));
  assert.deepEqual(next.connection.prompts[0].params.prompt, CONTINUE);
  const reply = await finishTurn(next, "used the result");
  assert.equal(reply.errorMessage, undefined);
  assert.equal(connection.prompts.length, 1, "nothing sent to the abandoned session again");
});

test("a tool result Pi sends just before agy's limit, held by a payload hook meanwhile, still continues the turn", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = importFixture(t), abandoned = new AbortController(), hook = deferred();
  const first = await started(h, [user("use echo")], 0, h.settings);
  const pending = first.connection.handlers.tool("echo", { value: "slow" }, abandoned.signal).catch((error) => error);
  const answer = await first.stream.result();
  t.mock.timers.tick(179_000);
  const next = h.stream([user("use echo"), answer, toolResult(answer, "done just in time")], { ...h.settings, onPayload: () => hook.promise });
  await tick();
  t.mock.timers.tick(1_000);
  abandoned.abort();
  await tick();
  assert.ok(await pending instanceof Error);
  hook.resolve(undefined);
  await until(() => h.connections[2]?.prompts.length > 0);
  assert.deepEqual(h.connections[2].prompts[0].params.prompt, CONTINUE);
  await finishTurn({ stream: next, connection: h.connections[2] }, "continued");
});

test("a compaction while such a continuation waits on its payload hook leaves it to the replacing request", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = importFixture(t), abandoned = new AbortController(), hook = deferred();
  const first = await started(h, [user("use echo")], 0, h.settings);
  const pending = first.connection.handlers.tool("echo", { value: "slow" }, abandoned.signal).catch((error) => error);
  const answer = await first.stream.result();
  t.mock.timers.tick(179_000);
  const stale = h.stream([user("use echo"), answer, toolResult(answer, "done")], { ...h.settings, onPayload: () => hook.promise });
  await tick();
  t.mock.timers.tick(1_000);
  abandoned.abort();
  await tick();
  assert.ok(await pending instanceof Error);
  await h.bridge.rebase();
  hook.resolve(undefined);
  assert.equal((await stale.result()).stopReason, "error");
  assert.equal(h.connections.length, 1, "the stale request opened nothing");
  const next = await started(h, [user("Summary of earlier work"), answer, toolResult(answer, "done")], 2, h.settings);
  assert.deepEqual(next.connection.prompts[0].params.prompt, CONTINUE);
  await finishTurn(next, "continued");
});

test("agy giving up on a call whose result Pi already sent, while Pi runs the next, ends the turn with the limit", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = harness(t), abandoned = new AbortController();
  const { stream, connection } = await started(h, [user("use echo twice")]);
  const a = connection.handlers.tool("echo", { value: "a" }, abandoned.signal);
  const first = await stream.result();
  const b = connection.handlers.tool("echo", { value: "b" }).catch((error) => error);
  t.mock.timers.tick(180_000);
  const history = [user("use echo twice"), first, toolResult(first, "a done")];
  const next = h.stream(history);
  await a;
  const second = await next.result();
  assert.equal(second.stopReason, "toolUse");
  abandoned.abort();
  await tick();
  assert.ok(await b instanceof Error);
  const late = await h.stream([...history, second, toolResult(second, "b done")]).result();
  assert.equal(late.errorMessage, MCP_LIMIT_TEXT);
});

test("a message sent while the tool ran comes after its result", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = importFixture(t);
  const { answer, history } = await outlived(t, h);
  const next = await started(h, [...history, toolResult(answer, "done after 650s"), user("and also this")], 2, h.settings);
  assert.ok(importedRows(h.databases[0]).some((row) => row.step_type === 132 && Buffer.from(row.step_payload).includes("done after 650s")));
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "and also this" }]);
  await finishTurn(next, "both");
});

test("a tool that failed or was cancelled after agy's limit continues with that outcome visible", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const outcome of ["Command failed: exit 1", "Tool call aborted"]) {
    const h = importFixture(t);
    const { answer, history } = await outlived(t, h);
    const next = await started(h, [...history, toolResult(answer, outcome, { isError: true })], 2, h.settings);
    const result = importedRows(h.databases[0]).find((row) => row.step_type === 132);
    assert.ok(Buffer.from(result.step_payload).includes(outcome), outcome);
    assert.equal(result.status, 7, "imported as a failed step");
    assert.deepEqual(next.connection.prompts[0].params.prompt, CONTINUE);
    await finishTurn(next, "saw it");
  }
});

test("each of several tools over agy's limit in one turn continues the turn", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = importFixture(t);
  const first = await outlived(t, h);
  const resumed = [...first.history, toolResult(first.answer, "first done")];
  // The first result's continuation, its history imported (connections 1 and 2), is given up on in turn.
  const second = await outlived(t, h, { value: "slower", messages: resumed, index: 2 });
  assert.equal(h.connections.length, 3);
  const next = await started(h, [...second.history, toolResult(second.answer, "second done")], 4, h.settings);
  assert.deepEqual(next.connection.prompts[0].params.prompt, CONTINUE);
  const rows = importedRows(h.databases[1]);
  assert.ok(rows.some((row) => Buffer.from(row.step_payload).includes("first done")));
  assert.ok(rows.some((row) => Buffer.from(row.step_payload).includes("second done")));
  await finishTurn(next, "both used");
});

test("the bridge does not end the turn for a tool call agy abandons before its limit", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = harness(t);
  const abandoned = new AbortController();
  const { stream, connection } = await started(h, [user("use echo")]);
  const pending = connection.handlers.tool("echo", { value: "quick" }, abandoned.signal);
  const answer = await stream.result();
  t.mock.timers.tick(60_000);
  abandoned.abort();
  await tick();
  assert.equal(connection.closed, false);
  const next = h.stream([user("use echo"), answer, toolResult(answer, "done")]);
  assert.deepEqual(await pending, { content: [{ type: "text", text: "done" }], isError: false });
  await finishTurn({ stream: next, connection });
});

test("agy giving up on a call whose result Pi sent but agy never received ends the continuation with the limit", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = harness(t);
  const abandoned = new AbortController();
  const { stream, connection } = await started(h, [user("use echo")]);
  const pending = connection.handlers.tool("echo", { value: "slow" }, abandoned.signal);
  const answer = await stream.result();
  t.mock.timers.tick(180_000);
  const next = h.stream([user("use echo"), answer, toolResult(answer, "done")]);
  await pending;
  abandoned.abort();
  const failure = await next.result();
  assert.equal(failure.errorMessage, MCP_LIMIT_TEXT);
  assert.equal(connection.closed, true);
  assert.equal(connection.prompts.length, 1);
});

test("a compaction after agy's limit continues from the tool's late result in a new native session", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = importFixture(t);
  const abandoned = new AbortController();
  const first = await started(h, [user("use echo")], 0, h.settings);
  const pending = first.connection.handlers.tool("echo", { value: "slow" }, abandoned.signal).catch((error) => error);
  const answer = await first.stream.result();
  t.mock.timers.tick(180_000);
  abandoned.abort();
  await tick();
  assert.ok(await pending instanceof Error);
  await h.bridge.rebase();
  const next = await started(h, [user("Summary of earlier work"), answer, toolResult(answer, "done")], 2, h.settings);
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "Continue from the tool result above." }]);
  await finishTurn(next, "continued");
});

test("a call agy gave up on early while it waited behind a stream hook is not given to Pi, and keeps the turn", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = harness(t), hook = deferred(), abandoned = new AbortController();
  const stream = h.stream([user("use echo")], { onProviderStreamEvent: () => hook.promise });
  await until(() => h.connections[0]?.prompts.length > 0);
  const connection = h.connections[0];
  connection.chunk("thinking it over");
  const call = connection.handlers.tool("echo", { value: "late" }, abandoned.signal).catch((error) => error);
  t.mock.timers.tick(60_000);
  abandoned.abort();
  t.mock.timers.tick(120_000);
  hook.resolve();
  assert.match(String(await call), /gave up/);
  assert.equal(connection.closed, false);
  connection.finish();
  assert.equal((await stream.result()).stopReason, "stop");
});

test("the limit counts from when agy made the call, not from when Pi got it", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = importFixture(t), hook = deferred();
  const stream = h.stream([user("use echo")], { ...h.settings, onProviderStreamEvent: () => hook.promise });
  await until(() => h.connections[0]?.prompts.length > 0);
  const connection = h.connections[0];
  connection.chunk("thinking it over");
  const pending = connection.handlers.tool("echo", { value: "slow" }).catch((error) => error);
  t.mock.timers.tick(100_000);
  hook.resolve();
  const answer = await stream.result();
  assert.equal(answer.stopReason, "toolUse");
  t.mock.timers.tick(80_000);
  connection.finish();
  assert.ok(await pending instanceof Error);
  const call = answer.content.find((block) => block.type === "toolCall");
  const next = await started(h, [user("use echo"), answer, toolResult(call.id, "done")], 2, h.settings);
  assert.deepEqual(next.connection.prompts[0].params.prompt, CONTINUE);
  await finishTurn(next, "continued");
});

test("a late disconnect of an earlier prompt's call does not end a newer prompt", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = harness(t), abandoned = new AbortController();
  const { stream, connection } = await started(h, [user("use echo")]);
  const pending = connection.handlers.tool("echo", { value: "slow" }, abandoned.signal);
  const answer = await stream.result();
  t.mock.timers.tick(180_000);
  const history = [user("use echo"), answer, toolResult(answer, "done")];
  const next = h.stream(history);
  await pending;
  const reply = await finishTurn({ stream: next, connection }, "answered");
  const newer = h.stream([...history, reply, user("next")]);
  await until(() => connection.prompts.length === 2);
  abandoned.abort();
  await tick();
  assert.equal(connection.closed, false);
  await finishTurn({ stream: newer, connection });
});

test("a queued call agy gave up on is dropped instead of being given to Pi", { timeout: 3000 }, async (t) => {
  const h = harness(t), abandoned = new AbortController();
  const { stream, connection } = await started(h, [user("use echo twice")]);
  const first = connection.handlers.tool("echo", { value: "a" });
  const answer = await stream.result();
  assert.equal(answer.stopReason, "toolUse");
  const second = connection.handlers.tool("echo", { value: "b" }, abandoned.signal).catch((error) => error);
  await tick();
  abandoned.abort();
  const next = h.stream([user("use echo twice"), answer, toolResult(answer, "done")]);
  await first;
  assert.ok(await second instanceof Error);
  connection.chunk("only a ran"); connection.finish();
  const final = await next.result();
  assert.equal(final.stopReason, "stop");
  assert.ok(!final.content.some((block) => block.type === "toolCall"), "b was not given to Pi");
  assert.equal(connection.closed, false);
});

// The limit seen when agy ends the prompt with the tool still pending continues the same way.
test("a prompt agy ends at the limit with a Pi tool pending continues from the tool's late result", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const h = importFixture(t);
  const { stream, connection } = await started(h, [user("use echo")], 0, h.settings);
  const pending = connection.handlers.tool("echo", { value: "slow" }).catch((error) => error);
  const answer = await stream.result();
  t.mock.timers.tick(180_000);
  connection.finish();
  assert.ok(await pending instanceof Error);
  const next = await started(h, [user("use echo"), answer, toolResult(answer, "done")], 2, h.settings);
  assert.deepEqual(next.connection.prompts[0].params.prompt, CONTINUE);
  assert.equal(connection.prompts.length, 1);
  await finishTurn(next, "continued");
});

function nativeUsageFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-agy-round-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const profile = join(root, "antigravity-cli", "conversations");
  mkdirSync(profile, { recursive: true });
  const db = new DatabaseSync(join(profile, sessionId + ".db"));
  t.after(() => db.close());
  db.exec(`CREATE TABLE trajectory_meta(cascade_id TEXT);
    CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, status INTEGER NOT NULL DEFAULT 0, step_type INTEGER, metadata BLOB, step_payload BLOB);`);
  db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(sessionId);
  const gen = (index, used, steps = [], breakdown = true) => {
    const context = protoBlob(protoField(1, used), protoField(4, 120), ...(breakdown ? [protoField(3, protoBlob(protoField(1, protoField(4, used)), protoField(2, used)))] : []));
    db.prepare("INSERT OR REPLACE INTO gen_metadata VALUES (?, ?)").run(index,
      protoBlob(protoField(1, protoBlob(protoField(4, protoField(2, used)), protoField(9, protoField(10, context)))), ...steps.map(step => protoField(2, step))));
  };
  const calls = (start, ...values) => {
    const encoded = values.map(value => protoBlob(protoField(1, value), protoField(2, `mcp_${mcpServerName([tool])}_echo`), protoField(3, JSON.stringify({ value, toolSummary: value }))));
    const insert = db.prepare("INSERT INTO steps(idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)");
    insert.run(start, 15, Buffer.alloc(0), protoBlob(protoField(1, 15), protoField(20, protoBlob(...encoded.map(call => protoField(7, call))))));
    for (const [i, call] of encoded.entries()) insert.run(start + i + 1, 132, protoField(4, call), protoBlob(protoField(1, 132), protoField(140, Buffer.alloc(0))));
    return [start, ...values.map((_, i) => start + i + 1)];
  };
  let saved;
  const h = harness(t, undefined, {}, { usageReader: createNativeUsageReader, newSession(c) { c.sessionId = sessionId; },
    save(state) { saved = structuredClone(state); return true; }, claim: () => true });
  const usage = (c, used) => c.handlers.update({ sessionId, update: { sessionUpdate: "usage_update", used } });
  return { ...h, gen, calls, usage, result: toolResult, reconnect() { h.bridge.settle(); h.bridge.reset(); h.bridge.restore(saved); }, settings: { env: { GEMINI_HOME: root } } };
}

test("steer keeps the baseline for a second tool from the old native generation", { timeout: 3000 }, async (t) => {
  const h = nativeUsageFixture(t), history = [user("use echo twice")];
  const { stream, connection } = await started(h, history, 0, h.settings);
  h.gen(0, 21, h.calls(1, "first", "second"));
  const first = connection.handlers.tool("echo", { value: "first" });
  const answer = await stream.result(), result = h.result(answer, "first result");
  const throughSteer = [...history, answer, result, user("steer")];
  const next = h.stream(throughSteer, h.settings);
  await until(() => connection.prompts.length === 2);
  connection.prompts[0].resolve({ stopReason: "end_turn" });
  assert.deepEqual(await first, { content: result.content, isError: false });

  const second = connection.handlers.tool("echo", { value: "second" }).catch(error => error);
  const secondAnswer = await next.result();
  assert.equal(secondAnswer.stopReason, "toolUse", secondAnswer.errorMessage);
  assert.equal(secondAnswer.usage.totalTokens, 0);
  const secondResult = h.result(secondAnswer, "second result");
  const final = h.stream([...throughSteer, secondAnswer, secondResult], h.settings);
  assert.deepEqual(await second, { content: secondResult.content, isError: false });
  h.gen(1, 23);
  h.usage(connection, 23);
  connection.chunk("done"); connection.finish();
  const completed = await final.result();
  assert.equal(completed.stopReason, "stop", completed.errorMessage);
  assert.equal(completed.usage.antigravity.raw.input, 23);
  assert.equal(connection.prompts.length, 2);
  assert.equal(h.connections.length, 1);
});

test("native sampling witnesses a rejected generation without an ACP usage update after reconnect", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const h = nativeUsageFixture(t), history = [user("first turn")];
  const first = await started(h, history, 0, h.settings);
  h.gen(0, 11); h.usage(first.connection, 11);
  first.connection.chunk("ready"); first.connection.finish();
  history.push(await first.stream.result(), user("use echo"));
  h.reconnect();
  const { stream, connection } = await started(h, history, 1, h.settings);
  assert.equal(connection.sessionId, first.connection.sessionId);
  h.gen(1, 21); // Native rejected the call; no MCP callback or ACP usage update.
  t.mock.timers.tick(250);
  h.gen(1, 21, [], false);
  h.gen(2, 23, h.calls(1, "accepted"));
  const pending = connection.handlers.tool("echo", { value: "accepted" }).catch(error => error);
  const answer = await stream.result();
  assert.equal(answer.stopReason, "toolUse", answer.errorMessage);
  assert.equal(answer.usage.antigravity.raw.input, 44);
  const result = h.result(answer, "accepted result"), next = h.stream([...history, answer, result], h.settings);
  assert.deepEqual(await pending, { content: result.content, isError: false });
  h.gen(3, 25); h.usage(connection, 25);
  connection.chunk("done"); connection.finish();
  assert.equal((await next.result()).stopReason, "stop");
});

test("steering in a tool gap preserves updates arriving immediately after old end_turn", { timeout: 3000 }, async (t) => {
  const h = harness(t);
  const { connection, history, pending, answer, result } = await enterToolGap(h, { resultText: "echoed" });
  const next = h.stream([...history, answer, result, user("steer now")]);
  await until(() => connection.prompts.length === 2);
  connection.chunk("stale");
  connection.prompts[0].resolve({ stopReason: "end_turn" });
  connection.handlers.update({ sessionId: connection.sessionId, update: { sessionUpdate: "usage_update", used: 30 } });
  connection.chunk("steered immediately");
  connection.prompts[1].resolve({ stopReason: "end_turn" });
  assert.deepEqual(await pending, { content: result.content, isError: false });
  const final = await next.result();
  assert.equal(final.stopReason, "stop");
  assert.deepEqual(final.content, [{ type: "text", text: "steered immediately" }]);
  assert.equal(final.usage.totalTokens, 30);
});

test("steer drops pre-steer queued text and holds parallel tools until the first result releases", { timeout: 3000 }, async (t) => {
  const h = harness(t), history = [user("use echo")], gate = deferred();
  const seen = [];
  const { stream, connection } = await started(h, history, 0, {
    onProviderStreamEvent: async (params) => {
      if (params.update?.content?.text === "gate") await gate.promise;
      seen.push(params.update?.content?.text);
    },
  });
  const firstTool = connection.handlers.tool("echo", { value: "first" });
  const answer = await stream.result();
  connection.chunk("gate");
  connection.chunk("pre-steer stale");
  const result = toolResult(answer, "first done");
  const steeredHistory = [...history, answer, result, user("steer")];
  const steered = h.stream(steeredHistory, {
    onProviderStreamEvent: async (params) => { seen.push(params.update?.content?.text); },
  });
  await until(() => connection.prompts.length === 2);
  let released = false;
  const firstReleased = firstTool.then((value) => { released = true; return value; });
  const secondTool = connection.handlers.tool("echo", { value: "second" });
  connection.prompts[0].resolve({ stopReason: "end_turn" });
  connection.chunk("fresh");
  await tick();
  assert.equal(released, false);
  gate.resolve();
  assert.deepEqual(await firstReleased, { content: result.content, isError: false });
  const secondCall = await steered.result();
  assert.equal(secondCall.stopReason, "toolUse");
  assert.equal(secondCall.content[0].text, "fresh");
  assert.equal(secondCall.content[1].arguments.value, "second");
  assert.equal(seen.includes("pre-steer stale"), false);
  const final = h.stream([...steeredHistory, secondCall, toolResult(secondCall.content[1].id, "second done")]);
  assert.deepEqual(await secondTool, { content: [{ type: "text", text: "second done" }], isError: false });
  await finishTurn({ stream: final, connection });
});

test("reset during steer handover drop check does not invoke provider hook", { timeout: 3000 }, async (t) => {
  const h = harness(t);
  const { connection, history, pending, answer, result } = await enterToolGap(h, { catchPending: true });
  let hookCalled = false;
  const next = h.stream([...history, answer, result, user("steer")], {
    onProviderStreamEvent: () => { hookCalled = true; },
  });
  await until(() => connection.prompts.length === 2);
  connection.prompts[0].resolve({ stopReason: "end_turn" });
  connection.chunk("after reset");
  h.bridge.reset();
  await pending;
  await next.result();
  await tick();
  assert.equal(hookCalled, false);
});

test("a steer aborted or refused before handover closes the session without releasing the result", { timeout: 3000 }, async (t) => {
  for (const phase of ["abort", "refused", "rejected"]) {
    const h = harness(t);
    const { connection, history, pending: rawPending, answer, result } = await enterToolGap(h);
    const pending = rawPending.then(() => null, error => error);
    const controller = new AbortController();
    const next = h.stream([...history, answer, result, user("steer")], { signal: controller.signal });
    await until(() => connection.prompts.length === 2);
    if (phase === "rejected") connection.prompts[1].reject(new Error("ACP request failed (-32000)"));
    else {
      if (phase === "abort") controller.abort();
      connection.prompts[0].resolve({ stopReason: phase === "abort" ? "end_turn" : "cancelled" });
    }
    const failure = await next.result();
    assert.equal(failure.stopReason, phase === "abort" ? "aborted" : "error");
    if (phase === "rejected") assert.equal(failure.errorMessage, "ACP request failed (-32000)");
    if (phase === "refused") assert.equal(failure.errorMessage, "Antigravity did not hand over the steered turn");
    assert.equal(ai.isRetryableAssistantError(failure), false);
    assert.ok(await pending instanceof Error);
    assert.equal(connection.closed, true);
    connection.chunk("late"); connection.finish();
    assert.equal(h.connections.length, 1);
  }
});

test("compaction inside a tool round rebuilds the native session and continues from the tool result", async (t) => {
  let saved;
  const h = importFixture(t, { save: state => { saved = state; return true; }, claim: () => true });
  const { connection, pending, answer, result } = await enterToolGap(h, { catchPending: true });
  assert.equal(answer.stopReason, "toolUse");
  await h.bridge.rebase();
  assert.ok(await pending instanceof Error);
  assert.equal(connection.closed, true);
  const compacted = [user("Summary of earlier work"), answer, result], original = structuredClone(compacted);
  const next = await started(h, compacted, 2, h.settings);
  assert.equal(h.connections[1].profile.historyTarget, true);
  assert.equal(next.connection.calls[0].method, "session/resume");
  assert.equal(importedRows(h.databases[0]).length, 3);
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "Continue from the tool result above." }]);
  const reply = await finishTurn(next, "continued");
  assert.deepEqual(compacted, original);
  h.bridge.settle();
  assert.equal(saved.historyLength, compacted.length + 1);
  const follow = h.stream([...compacted, reply, user("follow up")], h.settings);
  await until(() => next.connection.prompts.length === 2);
  assert.equal(h.connections.length, 3);
  assert.deepEqual(next.connection.prompts[1].params.prompt, [{ type: "text", text: "follow up" }]);
  await finishTurn({ stream: follow, connection: next.connection });
});

test("a retryable failure keeps the compaction continuation for a retry of the same context", async (t) => {
  const h = importFixture(t);
  const { answer, result } = await enterToolGap(h, { catchPending: true });
  await h.bridge.rebase();
  const compacted = [user("Summary of earlier work"), answer, result];
  const failing = await started(h, compacted, 2, h.settings);
  failing.connection.prompts[0].reject(new Error("529 overloaded"));
  assert.equal((await failing.stream.result()).errorMessage, "529 overloaded");
  const retry = await started(h, compacted, 4, h.settings);
  assert.equal(h.databases.length, 2);
  assert.deepEqual(retry.connection.prompts[0].params.prompt, [{ type: "text", text: "Continue from the tool result above." }]);
  await finishTurn(retry, "continued");
});

test("a second compaction before the rebased continuation succeeds keeps continuing from the tool result", async (t) => {
  for (const message of ["529 overloaded", "prompt is too long"]) {
    const h = importFixture(t);
    const { answer, result } = await enterToolGap(h, { catchPending: true });
    await h.bridge.rebase();
    const failing = await started(h, [user("Summary of earlier work"), answer, result], 2, h.settings);
    failing.connection.prompts[0].reject(new Error(message));
    assert.equal((await failing.stream.result()).errorMessage, message);
    await h.bridge.rebase();
    const retry = await started(h, [user("Shorter summary"), answer, result], 4, h.settings);
    assert.deepEqual(retry.connection.prompts[0].params.prompt, [{ type: "text", text: "Continue from the tool result above." }], message);
    await finishTurn(retry, "continued");
  }
});

test("tree navigation drops the rebased continuation that compaction keeps", async (t) => {
  const { id, handlers } = registerAntigravitySession(t, registerAntigravity);
  const registered = globalThis[Symbol.for("pi-custom:antigravity-bridges")].get(id), calls = [];
  registered.reset = () => { calls.push("reset"); };
  registered.rebase = () => { calls.push("rebase"); };
  handlers.get("session_tree")();
  handlers.get("session_compact")();
  assert.deepEqual(calls, ["reset", "rebase"]);

  const h = importFixture(t);
  const { answer, result } = await enterToolGap(h, { catchPending: true });
  await h.bridge.rebase();
  await h.bridge.reset();
  const failed = await h.stream([user("Summary of earlier work"), answer, result], h.settings).result();
  assert.equal(failed.errorMessage, "Antigravity cannot resume from a tool result. Send a new message to continue.");
  assert.equal(h.connections.length, 1);
});

test("a plain reset inside a tool round still rejects continuing from its tool result", async (t) => {
  const h = harness(t);
  const { history, pending, answer, result } = await enterToolGap(h, { catchPending: true });
  await h.bridge.reset();
  assert.ok(await pending instanceof Error);
  const failed = await h.stream([...history, answer, result]).result();
  assert.equal(failed.errorMessage, "Antigravity session context changed");
  assert.equal(h.connections.length, 1);
});

test("unadvertised thinking level fails before it is sent to agy", { timeout: 3000 }, async (t) => {
  const h = harness(t, undefined, { configOptions: [{ id: "thinking_level", category: "thought_level", options: [{ value: "low" }, { value: "high" }] }] });
  const answer = await h.stream([user("hello")], { reasoning: "minimal" }).result();
  assert.equal(answer.errorMessage, 'Antigravity does not support thinking level "minimal"');
  assert.equal(h.connections[0].calls.some(call => call.params?.configId === "thinking_level"), false);
});

test("changing thinking during a tool gap rejects rebuilding from its tool result", async (t) => {
  const h = harness(t, undefined, { configOptions: [{ id: "thinking_level", category: "thought_level", options: [{ value: "low" }, { value: "high" }] }] });
  const { connection, history, pending, answer, result } = await enterToolGap(h, { settings: { reasoning: "low" }, catchPending: true });
  const next = await h.stream([...history, answer, result], { reasoning: "high" }).result();
  assert.ok(await pending instanceof Error);
  assert.equal(connection.closed, true);
  assert.equal(next.errorMessage, "Antigravity cannot resume from a tool result. Send a new message to continue.");
  assert.equal(h.connections.length, 1);
  assert.equal(connection.prompts.length, 1);
});

test("an interrupted prompt aborts the tool-result continuation without retrying", { timeout: 3000 }, async (t) => {
  for (const phase of ["tool-gap", "continuation", "queued-hook"]) {
    const beforeContinuation = phase === "tool-gap";
    const h = harness(t);
    const { connection, history, pending, answer, result } = await enterToolGap(h, { catchPending: true });
    const interrupt = () => connection.prompts[0].reject(new DOMException("ACP output closed", "AbortError"));
    const payload = deferred(), hook = deferred();
    const next = h.stream([...history, answer, result, ...(beforeContinuation ? [user("steering")] : [])], {
      ...(beforeContinuation ? { onPayload: () => payload.promise } : {}),
      ...(phase === "queued-hook" ? { onProviderStreamEvent: () => hook.promise } : {}),
    });
    if (beforeContinuation) {
      await tick(); interrupt(); await pending; payload.resolve();
    } else {
      await pending;
      if (phase === "queued-hook") {
        connection.chunk("completed"); connection.finish(); await tick();
        hook.reject(new Error("Hook timed out"));
      } else interrupt();
    }
    const failure = await next.result();
    assert.equal(failure.stopReason, "error");
    assert.equal(failure.errorMessage, phase === "queued-hook"
      ? "Antigravity was interrupted after calling a tool and was not retried. Send a new message to continue."
      : "ACP output closed");
    assert.equal(ai.isRetryableAssistantError(failure), false);
    assert.equal(connection.closed, true);
    assert.equal(h.connections.length, 1);
    assert.equal(connection.prompts.length, 1);
    const events = []; for await (const event of next) events.push(event.type);
    assert.deepEqual(events, beforeContinuation ? ["error"] : ["start", "error"]);
  }
});

test("a retryable failure while Pi runs the tool is not retried, and the next message imports the tool's result", { timeout: 3000 }, async (t) => {
  const h = importFixture(t);
  const { connection, history, pending, answer, result } = await enterToolGap(h, { catchPending: true, resultText: "finished output" });
  connection.prompts[0].reject(new Error("503 overloaded"));
  assert.ok(await pending instanceof Error);
  const failure = await h.stream([...history, answer, result], h.settings).result();
  assert.equal(failure.errorMessage, "Antigravity was interrupted after calling a tool and was not retried. Send a new message to continue.");
  assert.equal(ai.isRetryableAssistantError(failure), false);
  assert.equal(h.connections.length, 1, "not retried");
  assert.equal(connection.prompts.length, 1, "nothing sent to agy again");
  // The next message, as Pi sends it: the failed answer stays in the history, and the core leaves it out.
  const next = await started(h, [...history, answer, result, failure, user("go on")], 2, h.settings);
  const rows = importedRows(h.databases[0]);
  assert.ok(rows.some((row) => row.step_type === 132 && Buffer.from(row.step_payload).includes("finished output")), "the tool's result is imported");
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "go on" }]);
  await finishTurn(next, "continued");
});

test("agy's reason for rejecting a prompt (-32602) reaches the error, without its internal prefix", { timeout: 3000 }, async (t) => {
  for (const [detail, expected] of [
    ["Invalid prompt: prompt[1]: image: media exceeds 20MB limit", "Antigravity rejected the message: image: media exceeds 20MB limit"],
    ["Invalid prompt: prompt[3]: total inline media exceeds 30MB limit", "Antigravity rejected the message: total inline media exceeds 30MB limit"],
    [undefined, "Antigravity rejected the message."],
    // A reason Pi's classifiers would take for a retryable error is left out.
    ["Invalid prompt: prompt[1]: image: upstream returned 503", "Antigravity rejected the message."],
    ["Invalid prompt: prompt[1]: prompt is too long", "Antigravity rejected the message."],
  ]) {
    const h = harness(t);
    const { stream, connection } = await started(h, [user("look")]);
    connection.prompts[0].reject(Object.assign(new Error("Antigravity request failed (-32602)"), { code: -32602, ...(detail ? { detail } : {}) }));
    const failure = await stream.result();
    assert.equal(failure.errorMessage, expected);
    assert.equal(ai.isRetryableAssistantError(failure), false);
    assert.equal(ai.isContextOverflow(failure, model.contextWindow), false);
  }
});

// Other failures after tool delivery are not retried, as a retry would rebuild a turn some tools of which ran; an overflow
// stays one, which Pi compacts before it continues (see the test of that above).
test("failures after tool delivery are not retried, and an overflow stays an overflow", { timeout: 3000 }, async (t) => {
  for (const phase of ["tool-gap", "continuation", "length", "steer-length", "payload"]) {
    const h = harness(t);
    const { connection, history, pending, answer, result } = await enterToolGap(h, { args: { value: "side effect" }, catchPending: true });
    if (phase === "tool-gap") {
      connection.prompts[0].reject(new Error("prompt is too long"));
      await pending;
    }
    const next = h.stream([...history, answer, result, ...(phase === "steer-length" ? [user("steer")] : [])], phase === "payload" ? {
      onPayload: () => { throw new Error("503 overloaded: prompt is too long"); },
    } : {});
    if (phase !== "tool-gap" && phase !== "payload") {
      if (phase === "steer-length") {
        await until(() => connection.prompts.length === 2);
        connection.prompts[0].resolve({ stopReason: "end_turn" });
      }
      await pending;
      if (phase.endsWith("length")) { connection.chunk("partial"); connection.finish({ stopReason: "max_tokens" }); }
      else connection.prompts[0].reject(new Error("503 overloaded"));
    }
    const failure = await next.result();
    assert.equal(failure.stopReason, "error", phase);
    const overflow = phase === "tool-gap" || phase === "payload";
    assert.equal(failure.errorMessage, phase.endsWith("length")
      ? "Antigravity stopped after tool delivery: max_tokens"
      : phase === "tool-gap" ? "prompt is too long" : phase === "payload" ? "503 overloaded: prompt is too long"
      : "Antigravity was interrupted after calling a tool and was not retried. Send a new message to continue.", phase);
    if (phase === "payload") assert.ok(await pending instanceof Error);
    assert.equal(ai.isRetryableAssistantError(failure), phase === "payload", phase);
    assert.equal(ai.isContextOverflow(failure, model.contextWindow), overflow, phase);
    assert.equal(ai.isRecoverableLength(failure, model.maxTokens), false);
    assert.equal(connection.closed, true);
    assert.equal(h.connections.length, 1);
    assert.equal(connection.prompts.length, phase === "steer-length" ? 2 : 1);
  }
});

test("a late tool-gap payload failure cannot reset another continuation or the next prompt", async (t) => {
  for (const phase of ["same-prompt", "next-prompt", "resolved-next-tool"]) {
    const h = harness(t), messages = [user("tool")];
    const { stream, connection } = await started(h, messages);
    const reply = connection.handlers.tool("echo", { value: "done" });
    const toolAnswer = await stream.result();
    messages.push(toolAnswer, toolResult(toolAnswer));
    const payload = deferred();
    const late = h.stream(messages, { onPayload: () => payload.promise });
    let current = h.stream(messages);
    await reply;
    if (phase !== "same-prompt") {
      connection.chunk("first completed"); connection.finish();
      messages.push(await current.result(), user("next"));
      current = h.stream(messages);
      await until(() => connection.prompts.length === 2);
    }
    let nextReply, nextTool;
    if (phase === "resolved-next-tool") {
      nextReply = connection.handlers.tool("echo", { value: "second prompt" });
      nextTool = await current.result();
      payload.resolve(undefined);
    } else payload.reject(new Error("503 overloaded"));
    assert.equal((await late.result()).stopReason, "error");
    assert.equal(connection.closed, false, phase);
    if (nextTool) {
      current = h.stream([...messages, nextTool, { role: "toolResult", toolCallId: nextTool.content[0].id, toolName: "echo", content: [{ type: "text", text: "second done" }] }]);
      assert.deepEqual(await nextReply, { content: [{ type: "text", text: "second done" }], isError: undefined });
    }
    connection.chunk("completed"); connection.finish();
    assert.equal((await current.result()).stopReason, "stop", phase);
    assert.equal(h.connections.length, 1);
  }
});

test("an update awaiting its hook cannot write into a new stream after reset", { timeout: 3000 }, async (t) => {
  const h = harness(t), hook = deferred();
  let entered = false;
  const first = await started(h, [user("first")], 0, { onProviderStreamEvent: async () => { entered = true; await hook.promise; } });
  first.connection.handlers.update({ sessionId: first.connection.sessionId, update: { sessionUpdate: "usage_update", used: 999 } });
  first.connection.chunk("stale");
  await until(() => entered);
  h.bridge.reset();
  assert.equal((await first.stream.result()).stopReason, "error");
  const next = await started(h, [user("next")], 1);
  hook.resolve();
  await tick();
  first.connection.finish();
  next.connection.chunk("fresh"); next.connection.finish({ stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 1 } });
  const answer = await next.stream.result();
  assert.deepEqual(answer.content, [{ type: "text", text: "fresh" }]);
  assert.equal(answer.usage.totalTokens, 8);
  const deltas = []; for await (const event of next.stream) if (event.type === "text_delta") deltas.push(event.delta);
  assert.deepEqual(deltas, ["fresh"]);
});

test("abort closes the transport and ignores late updates before starting a fresh session", { timeout: 3000 }, async (t) => {
  const h = harness(t), controller = new AbortController();
  const { stream, connection } = await started(h, [user("wait")], 0, { signal: controller.signal });
  controller.abort();
  assert.equal((await stream.result()).stopReason, "aborted");
  assert.equal(connection.closed, true);
  const next = await started(h, [user("retry")], 1);
  connection.chunk("stale"); connection.finish();
  next.connection.chunk("fresh"); next.connection.finish();
  assert.deepEqual((await next.stream.result()).content, [{ type: "text", text: "fresh" }]);
});

for (const action of ["abort", "reset"]) test(`${action} during the tool gap rejects the parked MCP request`, { timeout: 3000 }, async (t) => {
  const h = harness(t), controller = new AbortController();
  const { stream, connection } = await started(h, [user("tool")], 0, { signal: controller.signal });
  const pending = connection.handlers.tool("echo", { value: "hello" });
  // Observe rejection immediately, including cleanup after a failed assertion.
  const outcome = pending.then((value) => ({ value }), (error) => ({ error }));
  assert.equal((await stream.result()).stopReason, "toolUse");
  if (action === "abort") controller.abort(); else h.bridge.reset();
  await until(() => connection.closed);
  assert.match((await outcome).error.message, /aborted|session context changed/);
  connection.finish();
});

test("missing system-prompt or HTTP MCP support fails before session creation", { timeout: 3000 }, async (t) => {
  for (const [initialized, error] of [
    [{}, /systemPrompt\.append/],
    [{ agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: false } } } } }, /systemPrompt\.append/],
    [{ agentCapabilities: { ...agentCapabilities, mcpCapabilities: undefined } }, /HTTP MCP/],
    [{ agentCapabilities: { ...agentCapabilities, mcpCapabilities: { http: false } } }, /HTTP MCP/],
  ]) {
    const h = harness(t, initialized);
    const answer = await h.stream([user("hello")]).result();
    assert.equal(answer.stopReason, "error");
    assert.match(answer.errorMessage, error);
    assert.equal(h.connections.length, 1);
    assert.equal(h.connections[0].closed, true);
    assert.deepEqual(h.connections[0].calls, []);
  }
});

test("prompt capabilities are required only for the content actually sent", async (t) => {
  const image = [user([{ type: "image", mimeType: "image/png", data: "AA==" }])];
  for (const [messages, promptCapabilities, error] of [
    [image, {}, /image prompts/],
    [image, { image: true }, null],
    [[user("next")], {}, null],
  ]) {
    const h = harness(t, { agentCapabilities: { ...agentCapabilities, promptCapabilities } });
    const stream = h.stream(messages);
    if (error) {
      const answer = await stream.result();
      assert.equal(answer.stopReason, "error");
      assert.match(answer.errorMessage, error);
      assert.equal(h.connections[0].prompts.length, 0);
      assert.equal(h.connections[0].closed, true);
    } else {
      await until(() => h.connections[0]?.prompts.length > 0);
      h.connections[0].chunk("done"); h.connections[0].finish();
      assert.equal((await stream.result()).stopReason, "stop");
    }
  }
});

test("small history imports without embedded-context prompt support or a loss notification", async (t) => {
  const h = importFixture(t, { onImport: () => assert.fail("Lossless imports must not notify"), initialized: () => ({
    agentCapabilities: { ...agentCapabilities, promptCapabilities: {} }, agentInfo: { version: "1.5.15" },
  }) });
  const next = await started(h, importedHistory(), 1, h.settings);
  assert.equal(importedRows(h.databases[0]).length, 2);
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "new request" }]);
  next.connection.chunk("done"); next.connection.finish();
  assert.equal((await next.stream.result()).stopReason, "stop");
});

test("an explicit unmatched request owner cannot receive an import notice from the fallback bridge", async (t) => {
  const h = importFixture(t, { onImport: () => assert.fail("Unmatched request owners must not notify") });
  const messages = importedHistory();
  messages[0].content = "x".repeat(200_000);
  const next = await started(h, messages, 1, { ...h.settings, sessionId: randomUUID() });
  assert.equal(h.databases.length, 1);
  assert.equal(next.connection.calls[0].method, "session/resume");
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "new request" }]);
  next.connection.chunk("done"); next.connection.finish();
  assert.equal((await next.stream.result()).stopReason, "stop");
});

test("failed current image validation does not notify losses from the imported history", async (t) => {
  const h = importFixture(t, { onImport: () => assert.fail("Invalid prompts must not notify"), initialized: () => ({
    agentCapabilities: { ...agentCapabilities, promptCapabilities: {} }, agentInfo: { version: "1.5.15" },
  }) });
  const messages = importedHistory();
  messages[0].content = "x".repeat(185001);
  messages.at(-1).content = [{ type: "image", mimeType: "image/png", data: "AA==" }];
  const result = await h.stream(messages, h.settings).result();
  assert.match(result.errorMessage, /does not support image prompts/);
  assert.equal(importedRows(h.databases[0]).length, 3);
  assert.equal(h.connections[1].prompts.length, 0);
});

test("selected catalog IDs reach modern and legacy ACP model selection before prompting", async (t) => {
  for (const modern of [true, false]) {
    const h = harness(t, undefined, modern ? { configOptions: [{ id: "model_id", category: "model", type: "select" }] } : {});
    const stream = h.bridge.streamSimple({ ...model, id: "advertised-id" }, ai.normalizeContext({ systemPrompt: "Use Pi tools.", tools: [tool], messages: [user("hello")] }));
    await until(() => h.connections[0]?.prompts.length > 0);
    const connection = h.connections[0];
    assert.deepEqual(connection.calls[1], modern
      ? { method: "session/set_config_option", params: { sessionId: "session-1", configId: "model_id", value: "advertised-id" } }
      : { method: "session/set_model", params: { sessionId: "session-1", modelId: "advertised-id" } });
    connection.chunk("hello"); connection.finish();
    assert.equal((await stream.result()).stopReason, "stop");
  }
  for (const [session, advertised] of [[{ configOptions: [{ id: "model", category: "model", options: [{ group: "Gemini", options: [{ value: "gemini-other" }] }] }] }, false],
    [{ configOptions: [{ id: "model", category: "model", options: [] }], models: { availableModels: [{ modelId: "gemini-other" }] } }, false],
    [{ configOptions: [{ id: "model", category: "model", options: [] }], models: { availableModels: [{ modelId: model.id }] } }, true],
    [{ configOptions: [{ id: "model", category: "model", options: {} }] }, true]]) {
    const h = harness(t, undefined, session), stream = h.stream([user("hello")]);
    if (advertised) {
      await until(() => h.connections[0]?.prompts.length > 0);
      assert.equal(h.connections[0].calls.find(call => call.method === "session/set_config_option").params.value, model.id);
      h.connections[0].chunk("hello"); h.connections[0].finish();
      assert.equal((await stream.result()).stopReason, "stop");
    } else {
      assert.equal((await stream.result()).errorMessage, `Antigravity does not support model "${model.id}"`);
      assert.equal(h.connections[0].calls.some(call => call.method === "session/set_config_option"), false);
    }
  }
});

function registerAntigravitySession(t, registerFn = registerAntigravity, {
  id = randomUUID(),
  cwd = CUSTOM,
  hasUI,
  notices,
  sessionManager,
  startEvent = {},
} = {}) {
  const handlers = new Map();
  let provider;
  registerFn({
    registerProvider(name, value) {
      assert.equal(name, "antigravity");
      provider = { ...provider, ...value };
    },
    on(name, handler) { handlers.set(name, handler); },
  });
  const ctx = {
    cwd,
    modelRegistry: { getRegisteredProviderConfig: () => provider },
    sessionManager: { getSessionId: () => id, ...sessionManager },
    ...(hasUI !== undefined ? { hasUI } : {}),
    ...(notices ? { ui: { notify: (...args) => notices.push(args) } } : {}),
  };
  handlers.get("session_start")(startEvent, ctx);
  t.after(() => handlers.get("session_shutdown")());
  return { id, handlers, provider };
}

async function withStubbedAntigravity(t, prefix, stubCode, extraFiles = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, "bridge.cjs");
  writeFileSync(stub, stubCode);
  const alias = { "../core/bridge.ts": stub };
  const extraPaths = {};
  for (const [aliasKey, [fileName, code]] of Object.entries(extraFiles)) {
    const filePath = join(dir, fileName);
    writeFileSync(filePath, code);
    alias[aliasKey] = filePath;
    extraPaths[fileName] = filePath;
  }
  const isolated = createPiJiti(__filename, { moduleCache: false, alias });
  const { registerAntigravity: register } = await isolated.import(join(CUSTOM, "pi/index.ts"));
  return { dir, stub, extraPaths, register };
}

async function createTestModelRuntime() {
  const { ModelRuntime } = await jiti.import(join(PI_PACKAGE, "dist/core/model-runtime.js"));
  const { InMemoryCredentialStore } = await jiti.import(join(PI_PACKAGE, "node_modules/@earendil-works/pi-ai/dist/auth/credential-store.js"));
  const { InMemoryModelsStore } = await jiti.import(join(PI_PACKAGE, "node_modules/@earendil-works/pi-ai/dist/models-store.js"));
  return ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false });
}

test("provider registration routes requests to their Pi session and isolates lifecycle resets", async (t) => {
  const registry = globalThis[Symbol.for("pi-custom:antigravity-bridges")];
  const register = (id) => {
    const { handlers, provider } = registerAntigravitySession(t, registerAntigravity, { id });
    const bridge = registry.get(id), calls = [], resets = [];
    const state = { handlers, provider, calls, resets, closing: undefined };
    bridge.streamSimple = (...args) => { calls.push(args); return id; };
    bridge.reset = bridge.rebase = () => { resets.push(true); return state.closing; };
    return state;
  };
  const a = register("antigravity-test-a"), b = register("antigravity-test-b");
  assert.equal(b.provider.streamSimple(model, { messages: [] }, { sessionId: "antigravity-test-a" }), "antigravity-test-a");
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 0);
  assert.equal(b.provider.streamSimple(model, { messages: [] }, { sessionId: "antigravity-test-b" }), "antigravity-test-b");
  a.handlers.get("session_tree")();
  assert.equal(a.resets.length, 1);
  assert.equal(b.resets.length, 0);
  const closed = deferred();
  a.closing = closed.promise;
  let shutDown = false;
  const shutdown = a.handlers.get("session_shutdown")().then(() => { shutDown = true; });
  await tick();
  assert.equal(shutDown, false, "shutdown waits for the old native process before a successor resumes it");
  closed.resolve();
  await shutdown;
  assert.equal(registry.has("antigravity-test-a"), false);
  assert.equal(registry.has("antigravity-test-b"), true);
  assert.equal(b.provider.streamSimple(model, { messages: [] }, { sessionId: "antigravity-test-b" }), "antigravity-test-b");
  assert.equal(b.calls.length, 2);
  const independent = await b.provider.streamSimple(model, { messages: [] }, { fetch: () => { throw new Error("No network expected"); } }).result();
  assert.equal(independent.errorMessage, "Antigravity ACP cannot use custom fetch");
  assert.equal(b.calls.length, 2);
});

test("reset settles only after the native process stops", async (t) => {
  const stopped = deferred(), h = harness(t, undefined, {}, { stopped: () => stopped.promise });
  const { stream, connection } = await started(h, [user("hello")]);
  connection.chunk("hi"); connection.finish();
  await stream.result();
  let settled = 0;
  const closing = [h.bridge.reset(), h.bridge.reset()].map(reset => reset.then(() => { settled++; }));
  await tick();
  assert.equal(settled, 0, "a later reset still waits for the earlier stop");
  stopped.resolve();
  await Promise.all(closing);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("an idle agy process stops after a while, and the next turn resumes its native session", async (t) => {
  let saved, claims = 0;
  const h = harness(t, undefined, {}, { idleMs: 20, save: state => { saved = structuredClone(state); return true; }, claim: state => { claims++; const ok = JSON.stringify(saved) === JSON.stringify(state); saved = undefined; return ok; } });
  const history = [user("first")];
  const first = await started(h, history);
  history.push(await finishTurn(first, "answer"));
  h.bridge.settle();
  assert.equal(first.connection.closed, false);
  await sleep(60);
  assert.equal(first.connection.closed, true);
  assert.ok(saved, "the saved checkpoint stays for the next turn");
  const next = await started(h, [...history, user("second")], 1);
  assert.deepEqual([claims, saved], [1, undefined], "the next turn takes the saved checkpoint");
  assert.deepEqual([next.connection.calls[0].method, next.connection.calls[0].params.sessionId], ["session/resume", first.connection.sessionId]);
  assert.deepEqual(next.connection.prompts[0].params.prompt, [{ type: "text", text: "second" }]);
  await finishTurn(next);
  assert.equal(h.connections.length, 2);
});

test("agy sits idle for ten minutes by default", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness(t);
  const first = await started(h, [user("first")]);
  await finishTurn(first);
  t.mock.timers.tick(10 * 60_000 - 1);
  assert.equal(first.connection.closed, false);
  t.mock.timers.tick(1);
  assert.equal(first.connection.closed, true);
});

test("an unsaved checkpoint also resumes after the idle stop", async (t) => {
  const h = harness(t, undefined, {}, { idleMs: 20 });
  const history = [user("first")];
  const first = await started(h, history);
  history.push(await finishTurn(first));
  await sleep(60);
  assert.equal(first.connection.closed, true);
  const next = await started(h, [...history, user("second")], 1);
  assert.deepEqual([next.connection.calls[0].method, next.connection.calls[0].params.sessionId], ["session/resume", first.connection.sessionId]);
  await finishTurn(next);
});

test("agy is not stopped as idle while a prompt runs or waits for a tool result", async (t) => {
  const h = harness(t, undefined, {}, { idleMs: 20 });
  const running = await started(h, [user("slow")]);
  await sleep(60);
  assert.equal(running.connection.closed, false, "a running prompt");
  const history = [user("slow"), await finishTurn(running), user("use echo")];
  const gap = await enterToolGap(h, { history });
  await sleep(60);
  assert.equal(gap.connection.closed, false, "a tool gap");
  const next = h.stream([...history, gap.answer, gap.result]);
  assert.deepEqual(await gap.pending, { content: gap.result.content, isError: false });
  gap.connection.chunk("done"); gap.connection.finish();
  assert.equal((await next.result()).stopReason, "stop");
  assert.equal(h.connections.length, 1);
  await sleep(60);
  assert.equal(gap.connection.closed, true, "idle once the turn ended");
});

test("a request starting while idle keeps agy, also when its payload hook outlasts the idle time", async (t) => {
  const h = harness(t, undefined, {}, { idleMs: 30 });
  const history = [user("first")];
  const first = await started(h, history);
  history.push(await finishTurn(first));
  await sleep(15);
  const hook = deferred();
  const next = h.stream([...history, user("second")], { onPayload: () => hook.promise });
  // A request that fails before it starts restarts the idle time, not ending the waiting one.
  assert.equal((await h.stream([...history, user("x")], { maxTokens: 1 }).result()).stopReason, "error");
  await sleep(80);
  assert.equal(first.connection.closed, false);
  hook.resolve(undefined);
  await until(() => first.connection.prompts.length === 2);
  assert.equal(h.connections.length, 1);
  first.connection.chunk("again"); first.connection.finish();
  assert.equal((await next.result()).stopReason, "stop");
});

test("a request left stale by a reset while its payload hook runs does not keep the next agy from stopping", async (t) => {
  const h = harness(t, undefined, {}, { idleMs: 20 });
  const hook = deferred();
  t.after(() => hook.resolve(undefined));
  const stale = h.stream([user("stale")], { onPayload: () => hook.promise });
  await tick();
  h.bridge.reset();
  const history = [user("first")];
  const first = await started(h, history);
  await finishTurn(first);
  await sleep(60);
  assert.equal(first.connection.closed, true);
  hook.resolve(undefined);
  assert.equal((await stale.result()).stopReason, "error");
});

test("a stale request settling while agy sits idle keeps the idle deadline", async (t) => {
  const h = harness(t, undefined, {}, { idleMs: 40 });
  const hook = deferred();
  t.after(() => hook.resolve(undefined));
  const stale = h.stream([user("stale")], { onPayload: () => hook.promise });
  await tick();
  h.bridge.reset();
  const first = await started(h, [user("first")]);
  await finishTurn(first);
  await sleep(25);
  hook.resolve(undefined);
  assert.equal((await stale.result()).stopReason, "error");
  await sleep(30);
  assert.equal(first.connection.closed, true);
});

test("a request failing before it starts leaves agy to stop as idle", async (t) => {
  const h = harness(t, undefined, {}, { idleMs: 20 });
  const history = [user("first")];
  const first = await started(h, history);
  history.push(await finishTurn(first));
  await sleep(10);
  assert.equal((await h.stream([...history, user("x")], { maxTokens: 1 }).result()).stopReason, "error");
  await sleep(60);
  assert.equal(first.connection.closed, true);
});

test("a request arriving as idle agy stops resumes only after the old process exited", async (t) => {
  const stopped = deferred();
  t.after(() => stopped.resolve());
  const h = harness(t, undefined, {}, { idleMs: 20, stopped: () => stopped.promise });
  const history = [user("first")];
  const first = await started(h, history);
  history.push(await finishTurn(first));
  await sleep(60);
  assert.equal(first.connection.closed, true);
  const next = h.stream([...history, user("second")]);
  await sleep(40);
  assert.equal(h.connections.length, 1, "waits for the old process");
  stopped.resolve();
  await until(() => h.connections[1]?.prompts.length);
  assert.equal(h.connections.length, 2);
  assert.deepEqual([h.connections[1].calls[0].method, h.connections[1].calls[0].params.sessionId], ["session/resume", first.connection.sessionId]);
  h.connections[1].chunk("again"); h.connections[1].finish();
  assert.equal((await next.result()).stopReason, "stop");
});

test("reset waits for a late startup process even if closing it fails", async (t) => {
  const ready = deferred(), stopped = deferred();
  t.after(() => stopped.resolve());
  const h = harness(t, undefined, {}, {
    connectionReady(connection) { connection.stopped = stopped.promise; return ready.promise; },
    stopped: () => Promise.reject(new Error("could not confirm exit")),
  });
  const stream = h.stream([user("hello")]);
  await until(() => h.connections.length === 1);
  let settled = false;
  const closing = h.bridge.reset().then(() => { settled = true; });
  ready.resolve();
  await until(() => h.connections[0].closed);
  await tick();
  assert.equal(settled, false);
  assert.equal((await stream.result()).stopReason, "error");
  stopped.resolve();
  await closing;
});

test("changing thinking resumes the native session only after the old process stops", async (t) => {
  const stopped = deferred(), history = [user("hello")];
  t.after(() => stopped.resolve());
  const h = harness(t, undefined, { configOptions: [{ id: "thinking_level", category: "thought_level", options: [{ value: "low" }, { value: "high" }] }] }, { stopped: () => stopped.promise });
  const first = await started(h, history, 0, { reasoning: "low" });
  first.connection.chunk("hi"); first.connection.finish();
  const answer = await first.stream.result();
  const next = h.stream([...history, answer, user("again")], { reasoning: "high" });
  await until(() => first.connection.closed);
  assert.equal(h.connections.length, 1);
  stopped.resolve();
  await until(() => h.connections[1]?.prompts.length);
  assert.deepEqual(h.connections[1].calls[0], { method: "session/resume", params: { ...h.connections[1].calls[0].params, sessionId: first.connection.sessionId } });
  h.connections[1].chunk("again"); h.connections[1].finish();
  assert.equal((await next.result()).stopReason, "stop");
});

test("one-token warming requests are rejected before opening a connection", async (t) => {
  const h = harness(t);
  const answer = await h.stream([user("warm")], { maxTokens: 1, disableContinuation: true }).result();
  assert.equal(answer.errorMessage, "Antigravity ACP does not support cache-warming replays");
  assert.equal(h.connections.length, 0);
});

test("disabled continuation bypasses a registered bridge before touching its state", async (t) => {
  const { id, provider } = registerAntigravitySession(t);
  const bridge = globalThis[Symbol.for("pi-custom:antigravity-bridges")].get(id);
  let calls = 0, resets = 0;
  bridge.streamSimple = () => { calls++; throw new Error("Main bridge must not receive the independent request"); };
  bridge.reset = () => { resets++; };
  const stream = provider.streamSimple(model, { messages: [] }, {
    sessionId: id, disableContinuation: true, fetch: () => { throw new Error("No network expected"); },
  });
  const answer = await stream.result();
  assert.equal(answer.errorMessage, "Antigravity ACP cannot use custom fetch");
  assert.equal(calls, 0);
  assert.equal(resets, 0);
  assert.equal(globalThis[Symbol.for("pi-custom:antigravity-bridges")].get(id), bridge);
});

for (const disableContinuation of [false, true]) test(`${disableContinuation ? "Disabled continuation" : "Unknown routing IDs"} uses disposable bridges without interrupting the main tool gap`, async (t) => {
  const { stub, register } = await withStubbedAntigravity(t, "pi-agy-disposable-",
    "exports.PROVIDER_ID='antigravity'; exports.createAntigravityBridge=options=>exports.factory(options);");
  const instances = [];
  require(stub).factory = options => {
    const h = harness(t, undefined, {}, options);
    instances.push({ ...h, options });
    return h.bridge;
  };
  const { id: owner, handlers, provider } = registerAntigravitySession(t, register, {
    sessionManager: { getSessionFile: () => undefined, getLeafId: () => undefined },
  });
  const request = (id, messages, options = {}) => provider.streamSimple(model,
    ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool], messages }), { ...options, sessionId: id });
  const main = instances[0], original = [user("main request")];
  const first = request(owner, original);
  await until(() => main.connections[0]?.prompts.length);
  const connection = main.connections[0];
  let toolSettled = false;
  const toolReply = connection.handlers.tool("echo", { value: "main result" });
  void toolReply.then(() => { toolSettled = true; }, () => { toolSettled = true; });
  const assistant = await first.result(), call = assistant.content.find(block => block.type === "toolCall");
  for (const outcome of ["stop", "error", "aborted"]) {
    const controller = new AbortController(), id = disableContinuation ? owner : randomUUID();
    const auxiliary = request(id, [user("auxiliary request")], { signal: controller.signal, disableContinuation });
    assert.equal(instances.length, 2 + ["stop", "error", "aborted"].indexOf(outcome));
    const temporary = instances.at(-1);
    assert.equal(temporary.options.piSessionId(), id);
    assert.equal(temporary.options.independent, true);
    assert.equal(globalThis[Symbol.for("pi-custom:antigravity-bridges")].has(id), disableContinuation);
    for (const hook of ["save", "claim", "onImport"]) assert.equal(temporary.options[hook], undefined);
    await until(() => temporary.connections[0]?.prompts.length);
    if (outcome === "error") temporary.connections[0].prompts[0].reject(new Error("Synthetic backend error"));
    else if (outcome === "aborted") controller.abort();
    else { temporary.connections[0].chunk("auxiliary answer"); temporary.connections[0].finish(); }
    assert.equal((await auxiliary.result()).stopReason, outcome);
    await tick();
    assert.equal(temporary.connections[0].closed, true);
    assert.equal(connection.closed, false);
    assert.equal(toolSettled, false);
    assert.equal(main.connections.length, 1);
  }
  const continued = request(owner, [...original, assistant, toolResult(call.id, "main result")]);
  assert.deepEqual(await toolReply, { content: [{ type: "text", text: "main result" }], isError: false });
  await finishTurn({ stream: continued, connection }, "main answer");
  assert.equal(main.connections.length, 1);
  assert.equal(connection.prompts.length, 1);
  // A one-shot request outlives the Session whose cwd it took; its own signal stops it.
  const controller = new AbortController();
  const pending = request(randomUUID(), [user("pending auxiliary")], { signal: controller.signal });
  const temporary = instances.at(-1);
  await until(() => temporary.connections[0]?.prompts.length);
  await handlers.get("session_shutdown")();
  assert.equal(temporary.connections[0].closed, false);
  controller.abort();
  assert.equal((await pending.result()).stopReason, "aborted");
  await tick();
  assert.equal(temporary.connections[0].closed, true);
});

test("a Pi session's idle agy stops, and its next turn resumes the native session", async (t) => {
  const { stub, register } = await withStubbedAntigravity(t, "pi-agy-idle-",
    "exports.PROVIDER_ID='antigravity'; exports.createAntigravityBridge=options=>exports.factory(options);");
  const instances = [];
  require(stub).factory = options => { const h = harness(t, undefined, {}, options); instances.push({ ...h, options }); return h.bridge; };
  const { id, handlers, provider } = registerAntigravitySession(t, pi => register(pi, { idleMs: 20 }), {
    sessionManager: { getSessionFile: () => undefined, getLeafId: () => undefined },
  });
  const request = messages => provider.streamSimple(model, ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool], messages }), { sessionId: id });
  const main = instances[0], history = [user("first")];
  assert.equal(main.options.idleMs, 20);
  const first = request(history);
  await until(() => main.connections[0]?.prompts.length);
  history.push(await finishTurn({ stream: first, connection: main.connections[0] }));
  handlers.get("agent_settled")();
  await sleep(60);
  assert.equal(main.connections[0].closed, true);
  const next = request([...history, user("second")]);
  await until(() => main.connections[1]?.prompts.length);
  assert.deepEqual([main.connections[1].calls[0].method, main.connections[1].calls[0].params.sessionId], ["session/resume", main.connections[0].sessionId]);
  await finishTurn({ stream: next, connection: main.connections[1] });
});

test("independent requests without a routing ID can import history without continuation persistence", async (t) => {
  const { dir: directory, stub, register } = await withStubbedAntigravity(t, "pi-agy-independent-",
    "exports.PROVIDER_ID='antigravity'; exports.createAntigravityBridge=options=>exports.factory(options);");
  const instances = [];
  require(stub).factory = options => {
    const h = importFixture(t, options);
    instances.push({ ...h, options });
    return h.bridge;
  };
  const { provider } = registerAntigravitySession(t, register, { cwd: directory });
  const stream = provider.streamSimple(model, ai.normalizeContext({ messages: importedHistory() }), {
    disableContinuation: true, ...instances[0].settings,
  });
  const temporary = instances[1];
  assert.match(temporary.options.piSessionId(), /^[0-9a-f-]{36}$/);
  for (const hook of ["save", "claim", "onImport"]) assert.equal(temporary.options[hook], undefined);
  await until(() => temporary.connections[1]?.prompts.length);
  assert.equal(temporary.connections[1].calls[0].method, "session/resume");
  await finishTurn({ stream, connection: temporary.connections[1] }, "summary");
  await tick();
  assert.equal(temporary.connections[1].closed, true);
  assert.equal(instances[0].connections.length, 0);
});

test("one-shot requests and refreshes use a live Session of the serving model runtime", async (t) => {
  const { dir: root, extraPaths, register } = await withStubbedAntigravity(t, "pi-agy-stale-", `exports.PROVIDER_ID = 'antigravity';
exports.createAntigravityBridge = options => ({ reset() {}, restore() {}, settle() {},
  streamSimple() { return { result: async () => ({ cwd: options.cwd(), id: options.piSessionId() }) }; } });`, {
    "../core/catalog.ts": ["catalog.cjs", `exports.cwds = [];
exports.catalogModel = id => ({ id });
exports.isGeminiModelId = () => true;
exports.discoverModels = async cwd => { exports.cwds.push(cwd); throw new Error("Synthetic refresh failure"); };`],
  });
  const catalog = extraPaths["catalog.cjs"];
  t.after(() => { delete globalThis[Symbol.for("pi-custom:antigravity-models")]; });
  // Pi registers a Session's provider when it loads extensions, and emits session_start later.
  const load = (cwd, runtime) => {
    const handlers = new Map(), notices = [], id = randomUUID(), session = { handlers, notices, id, stale: false };
    register({ registerProvider: (name, config) => runtime.registerProvider(name, config), on(name, handler) { handlers.set(name, handler); } });
    // Pi's ctx getters throw once it disposes the Session.
    const guard = (value) => () => { if (session.stale) throw new Error("stale ctx"); return value; };
    session.start = () => {
      handlers.get("session_start")({}, Object.defineProperties({}, {
        cwd: { get: guard(cwd) },
        ui: { get: guard({ notify: (...args) => notices.push(args) }) },
        modelRegistry: { get: guard(runtime) },
        sessionManager: { get: guard({ getSessionId: () => id, getBranch: () => [] }) },
      }));
      t.after(() => handlers.get("session_shutdown")());
      return session;
    };
    return session;
  };
  const shared = await createTestModelRuntime(), separate = await createTestModelRuntime();
  const config = () => shared.getRegisteredProviderConfig("antigravity");
  for (const name of ["main", "loading", "other", "later", "child"]) mkdirSync(join(root, name));
  const main = load(join(root, "main"), shared).start();
  // A request selects the callback while a child loads; more Sessions load and start before it runs.
  load(join(root, "loading"), shared);
  const selected = config().streamSimple;
  const other = load(join(root, "other"), separate).start();
  load(join(root, "later"), shared);
  assert.deepEqual(await selected(model, { messages: [] }, { sessionId: "summary-request" }).result(), { cwd: join(root, "main"), id: "summary-request" });
  const child = load(join(root, "child"), shared).start();
  const request = async (options) => config().streamSimple(model, { messages: [] }, options).result();
  assert.notEqual((await request()).id, child.id, "a request without a routing ID stays off the Session bridge");
  assert.equal((await request({ sessionId: main.id, disableContinuation: true })).cwd, join(root, "main"));
  // Pi disposes the child before its session_shutdown handlers release it, as after a shutdown timeout.
  child.stale = true;
  assert.deepEqual(await request({ sessionId: "summary-request" }), { cwd: join(root, "main"), id: "summary-request" });
  assert.equal((await request()).cwd, join(root, "main"));
  await assert.rejects(config().refreshModels({ allowNetwork: true, signal: new AbortController().signal }), /Synthetic refresh failure/);
  assert.deepEqual(require(catalog).cwds, [join(root, "main")]);
  assert.deepEqual([main.notices, other.notices, child.notices], [[["Could not refresh Antigravity models (Synthetic refresh failure).", "warning"]], [], []]);
});

test("non-durable Pi sessions retain ownership and route import notices only to their own UI", async (t) => {
  const { stub, register } = await withStubbedAntigravity(t, "pi-agy-owner-", `exports.PROVIDER_ID = 'antigravity';
exports.options = [];
exports.createAntigravityBridge = options => {
  exports.options.push(options);
  return { reset() {}, restore() {}, settle() {},
    streamSimple(model, transcript, request) { options.onImport(request.losses); return options.piSessionId(); }
  };
};`);
  const registerSession = (hasUI) => {
    const notices = [];
    const { id, provider } = registerAntigravitySession(t, register, {
      hasUI, notices, sessionManager: { getSessionFile: () => undefined, getLeafId: () => "leaf" },
    });
    const options = require(stub).options.at(-1);
    assert.equal(options.piSessionId(), id);
    assert.equal(options.save({ sessionId: "native-session" }), undefined);
    return { id, provider, notices };
  };
  const a = registerSession(true), b = registerSession(true), headless = registerSession(false);
  const zero = { toolResultsTruncated: 0, toolResultsMissing: 0, toolImagesOmitted: 0, userImagesOmitted: 0 };
  const plural = { toolResultsTruncated: 2, toolResultsMissing: 2, toolImagesOmitted: 3, userImagesOmitted: 1 };
  assert.equal(b.provider.streamSimple(model, {}, { sessionId: a.id, losses: plural }), a.id);
  assert.deepEqual(a.notices, [["Antigravity imported this history with 2 tool results shortened, 2 tool results missing, 4 images omitted.", "warning"]]);
  assert.deepEqual(b.notices, []);
  const singular = { toolResultsTruncated: 1, toolResultsMissing: 1, toolImagesOmitted: 0, userImagesOmitted: 1 };
  assert.equal(a.provider.streamSimple(model, {}, { sessionId: b.id, losses: singular }), b.id);
  assert.deepEqual(b.notices, [["Antigravity imported this history with 1 tool result shortened, 1 tool result missing, 1 image omitted.", "warning"]]);
  a.provider.streamSimple(model, {}, { sessionId: a.id, losses: zero });
  a.provider.streamSimple(model, {}, { sessionId: headless.id, losses: singular });
  assert.equal(a.notices.length, 1);
  assert.equal(b.notices.length, 1);
  assert.deepEqual(headless.notices, []);
});

const root = mkdtempSync(join(tmpdir(), "pi-acp-transport-"));
const executable = join(root, "mock-agy");
const originalGeminiHome = process.env.GEMINI_HOME;
process.env.GEMINI_HOME = join(root, "gemini");
mkdirSync(process.env.GEMINI_HOME);
after(() => {
  if (originalGeminiHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = originalGeminiHome;
  rmSync(root, { recursive: true, force: true });
});
writeFileSync(executable, `#!${process.execPath}
const readline = require('node:readline');
if (process.env.ACP_FIXTURE_STOP_FILE) {
  setInterval(() => {}, 1000);
  process.on('SIGTERM', () => setTimeout(() => {
    require('node:fs').writeFileSync(process.env.ACP_FIXTURE_STOP_FILE, 'stopped'); process.exit(0);
  }, 100));
}
const send = (message) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...message})+'\\n');
let permissionPrompt, waitingPrompt, permissionReplies = [];
readline.createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (!m.method) {
    if (String(m.id).startsWith('permission-')) {
      permissionReplies.push(m.result.outcome);
      if (permissionReplies.length === 10) send({id:permissionPrompt,result:permissionReplies});
    } else send({method:'session/update',params:{reply:m}});
    return;
  }
  if (m.method === 'initialize') {
    send({method:'session/update',params:{started:true}});
    if (process.env.ACP_FIXTURE_MODE === 'silent') return;
    if (process.env.ACP_FIXTURE_MODE === 'exit') process.exit(7);
    send({id:m.id,result:{protocolVersion:1,received:m.params,argv:process.argv.slice(2),cwd:process.cwd(),home:process.env.HOME,xdgConfig:process.env.XDG_CONFIG_HOME,xdgData:process.env.XDG_DATA_HOME}});
  } else if (m.method === 'session/new') {
    const session = JSON.parse(process.env.ACP_FIXTURE_SESSION || '{}');
    send(session.error ? {id:m.id,error:{code:session.errorCode ?? -32000,message:'secret-upstream'}} : {id:m.id,result:session});
  } else if (m.method === 'activity') {
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'still working'}}}});
    send({id:m.id,result:{ok:true}});
  } else if (m.method === 'session/prompt') {
    if (m.params.wait) { waitingPrompt = m; send({method:'session/update',params:{sessionId:m.params.sessionId,waiting:true}}); return; }
    permissionPrompt = m.id;
    const srv = m.params.serverName || 'pi';
    const cases = [
      {name:'mcp_' + srv + '_echo'},
      {name:'run_command'},
      {name:'mcp_' + srv + '_missing'},
      {name:'mcp_pi-bridge_pi_echo'},
      {name:'mcp_' + srv + '_echo',sessionId:'unrelated'},
      {title:'Run mcp_' + srv + '_echo'},
      {name:'call_mcp_tool',rawInput:{ServerName:srv,ToolName:'echo'}},
      {name:'call_mcp_tool',rawInput:{ServerName:'other',ToolName:'echo'}},
      {name:'call_mcp_tool',rawInput:{ServerName:srv,ToolName:'missing'}},
      {name:'call_mcp_tool',rawInput:{ServerName:srv,ToolName:'echo'},sessionId:'unrelated'},
    ];
    cases.forEach(({sessionId = m.params.sessionId, ...toolCall}, i) => send({id:'permission-'+i,method:'session/request_permission',params:{sessionId,toolCall,options:[{optionId:'always',kind:'allow_always'},{optionId:'once',kind:'allow_once'},{optionId:'no',kind:'reject_once'}]}}));
  } else if (m.method === 'session/cancel') {
    send({method:'session/update',params:{sessionId:m.params.sessionId,cancelReceived:true,hadId:Object.hasOwn(m,'id')}});
    if (process.env.ACP_FIXTURE_MODE !== 'cancel-silent') send({id:waitingPrompt.id,result:{stopReason:'cancelled'}});
  } else if (m.method === 'session/close') {
    send({id:m.id,result:{}});
  } else if (m.method === 'exercise') {
    for (const [i, method] of ['session/request_permission','fs/read_text_file','fs/write_text_file','terminal/create','terminal/output','terminal/kill','terminal/release','terminal/wait_for_exit'].entries()) send({id:'agent-'+i,method,params:{options:[{optionId:'yes',kind:'allow_always'}]}});
    send({id:m.id,result:{ok:true}});
  } else if (m.method === 'crash') { process.stderr.write('secret-stderr'); process.exit(9); }
  else if (m.method === 'invalid') process.stdout.write('not-json\\n');
  else if (m.method === 'error') send({id:m.id,error:{code:m.params.code ?? -32000,message:m.params.message ?? 'secret-upstream'}});
  else if (m.method === 'hang') send({method:'session/update',params:{hanging:true}});
  else send({id:m.id,result:m.params});
});
`, { mode: 0o700 });
let createAcpConnection, Client, StreamableHTTPClientTransport;
before(async () => {
  ({ createAcpConnection } = await jiti.import(join(CUSTOM, "core/transport.ts")));
  ({ Client } = await import("@modelcontextprotocol/sdk/client/index.js"));
  ({ StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js"));
});

function fixture(t, mode, session) {
  const saved = [process.env.AGY_ACP_BIN, process.env.ACP_FIXTURE_MODE, process.env.ACP_FIXTURE_SESSION];
  process.env.AGY_ACP_BIN = executable;
  if (mode) process.env.ACP_FIXTURE_MODE = mode; else delete process.env.ACP_FIXTURE_MODE;
  if (session) process.env.ACP_FIXTURE_SESSION = JSON.stringify(session); else delete process.env.ACP_FIXTURE_SESSION;
  t.after(() => {
    for (const [key, value] of [["AGY_ACP_BIN", saved[0]], ["ACP_FIXTURE_MODE", saved[1]], ["ACP_FIXTURE_SESSION", saved[2]]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}
async function waitForTransport(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Expected fixture event");
}
const tools = [{ name: "echo", description: "Echo a value", parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }];
const noopCallbacks = { update() {}, tool: async () => ({ content: [] }) };
async function openConnection(t, callbacks = noopCallbacks, toolList, env, signal, profile) {
  const connection = await createAcpConnection(root, callbacks, toolList, env, signal, profile);
  t.after(() => connection.close());
  return connection;
}
async function connectMcpClient(t, connection) {
  const headers = Object.fromEntries(connection.mcpServer.headers.map(({ name, value }) => [name, value]));
  const client = new Client({ name: "fixture", version: "1" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.mcpServer.url), { requestInit: { headers } }));
  return { client, headers };
}

test("initializes the verified CLI launch and serves authenticated, namespaced Pi tools", async (t) => {
  fixture(t);
  const calls = [];
  const connection = await openConnection(t, {
    update() {}, tool: async (name, args) => { calls.push({ name, args }); return { content: [{ type: "text", text: args.value }], isError: false }; },
  }, tools);
  assert.deepEqual(connection.initialized.received.clientCapabilities, {});
  assert.deepEqual(connection.initialized.argv, ["acp", "--process-per-session", "--disable-telemetry", "--include-default-customizations=false", "--agent", "pi"]);
  assert.equal(connection.initialized.cwd, realpathSync(root));
  assert.equal(connection.initialized.home, process.env.HOME);
  assert.equal(connection.initialized.xdgConfig, process.env.XDG_CONFIG_HOME);
  assert.equal(connection.initialized.xdgData, process.env.XDG_DATA_HOME);
  assert.equal(connection.mcpServer.type, "http");
  assert.equal(connection.mcpServer.name, mcpServerName(tools));
  const extra = { name: "message_user", description: "Send", parameters: {} };
  assert.notEqual(mcpServerName(tools), mcpServerName([...tools, extra]));
  assert.equal(mcpServerName([...tools, extra]), mcpServerName([extra, ...tools]));
  assert.equal(new URL(connection.mcpServer.url).hostname, "127.0.0.1");
  assert.equal((await fetch(connection.mcpServer.url)).status, 401);
  const { client, headers } = await connectMcpClient(t, connection);
  assert.deepEqual((await client.listTools()).tools, [{ name: "echo", description: "Echo a value", inputSchema: tools[0].parameters }]);
  assert.deepEqual(await client.callTool({ name: "echo", arguments: { value: "hello" } }), { content: [{ type: "text", text: "hello" }], isError: false });
  assert.deepEqual(calls, [{ name: "echo", args: { value: "hello" } }]);
  const invalid = await client.callTool({ name: "missing", arguments: {} }).catch((e) => e);
  assert.match(String(invalid), /Unknown Pi tool/);
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest(connection.mcpServer.url, { method: "POST", headers: { ...headers, Host: "attacker.example", Accept: "application/json, text/event-stream", "Content-Type": "application/json" } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }));
  });
  assert.equal(status, 403);
  connection.close();
  await assert.rejects(connection.request("echo", {}), /closed/);
  await assert.rejects(fetch(connection.mcpServer.url));
});

test("installs the Pi agent once and refuses a different existing definition without overwriting it", async (t) => {
  fixture(t);
  const geminiDir = mkdtempSync(join(root, "agent-install-"));
  const path = join(geminiDir, "config/agents/pi/agent.md");
  const first = await createAcpConnection(root, noopCallbacks, [], { GEMINI_HOME: geminiDir });
  await first.close();
  assert.equal(readFileSync(path, "utf8"), AGENT_DEFINITION);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const before = statSync(path, { bigint: true });
  const reused = await createAcpConnection(root, noopCallbacks, [], { GEMINI_HOME: geminiDir });
  await reused.close();
  assert.equal(statSync(path, { bigint: true }).mtimeNs, before.mtimeNs);
  writeFileSync(path, "user-owned agent definition");
  await assert.rejects(createAcpConnection(root, noopCallbacks, [], { GEMINI_HOME: geminiDir }), /Existing Antigravity agent conflicts/);
  assert.equal(readFileSync(path, "utf8"), "user-owned agent definition");
});

test("default-profile creation uses an awaited writer and resume uses MCP workers without app-data overrides", async (t) => {
  fixture(t);
  const marker = join(root, "writer-stopped");
  const profile = { geminiDir: root, historyTarget: true };
  const rejectTool = { update() {}, tool: async () => { throw new Error("Unexpected tool"); } };
  const connection = await createAcpConnection(root, rejectTool, [], { ACP_FIXTURE_STOP_FILE: marker }, undefined, profile);
  assert.deepEqual(connection.initialized.argv, ["acp", "--gemini-dir", root,
    "--disable-telemetry", "--include-default-customizations=false", "--agent", "pi"]);
  assert.equal(readFileSync(join(root, "config/agents/pi/agent.md"), "utf8"), AGENT_DEFINITION);
  const stopped = connection.close();
  assert.equal(connection.closed, true);
  assert.ok(stopped instanceof Promise);
  await stopped;
  assert.equal(readFileSync(marker, "utf8"), "stopped");
  await connection.close();
  const resumed = await createAcpConnection(root, rejectTool, [], undefined, undefined, { geminiDir: root });
  assert.deepEqual(resumed.initialized.argv, ["acp", "--process-per-session", "--gemini-dir", root,
    "--disable-telemetry", "--include-default-customizations=false", "--agent", "pi"]);
  await resumed.close();
});

test("forwards updates, cancels permissions and denies all filesystem and terminal RPCs", async (t) => {
  fixture(t);
  const updates = [];
  const connection = await openConnection(t, { update: (params) => updates.push(params), tool: async () => { throw new Error("Unexpected tool"); } });
  assert.deepEqual(await connection.request("exercise", {}), { ok: true });
  await waitForTransport(() => updates.filter((event) => event.reply).length === 8);
  const replies = updates.filter((event) => event.reply).map((event) => event.reply);
  assert.deepEqual(replies[0], { jsonrpc: "2.0", id: "agent-0", result: { outcome: { outcome: "cancelled" } } });
  for (const reply of replies.slice(1)) assert.equal(reply.error.code, -32601);
  await assert.rejects(connection.request("error", {}), { code: -32000, message: "Antigravity is not signed in. Run `agy` on the machine running Pi to sign in." });
  await assert.rejects(connection.request("error", { code: -32603 }), { code: -32603, message: "Antigravity request failed (-32603)" });
  await assert.rejects(connection.request("error", { code: -32602, message: ` Invalid params:\n\tprompt ${"x".repeat(300)}` }),
    { code: -32602, message: "Antigravity request failed (-32602)", detail: `Invalid params: prompt ${"x".repeat(177)}` });
  assert.deepEqual(await connection.request("echo", { still: "alive" }), { still: "alive" });
});

test("a closed connection says so in words Pi still retries", async (t) => {
  fixture(t);
  const message = "Antigravity connection closed. Send a new message to continue.";
  const connection = await openConnection(t);
  const prompt = connection.request("session/prompt", { sessionId: "closing", wait: true }).then(() => assert.fail("the prompt resolved"), (error) => error);
  await connection.request("echo", {});
  await connection.close();
  const closed = await prompt;
  assert.equal(closed.message, message);
  await assert.rejects(connection.request("echo", {}), { message });
  // The prompt's own rejection, through the bridge, ends the turn with an error Pi retries.
  const h = harness(t);
  const { stream, connection: live } = await started(h, [user("hello")]);
  live.prompts[0].reject(closed);
  const answer = await stream.result();
  assert.equal(answer.stopReason, "error");
  assert.equal(answer.errorMessage, message);
  assert.equal(ai.isRetryableAssistantError(answer), true);
});

test("only registered Pi MCP tools in the active prompt receive one-time permission", async (t) => {
  fixture(t);
  const connection = await openConnection(t, noopCallbacks, tools);
  const outcomes = await connection.request("session/prompt", { sessionId: "fixture-session", serverName: connection.mcpServer.name, prompt: [{ type: "text", text: "hello" }] });
  assert.deepEqual(outcomes, [
    { outcome: "selected", optionId: "once" },
    ...Array.from({ length: 5 }, () => ({ outcome: "cancelled" })),
    { outcome: "selected", optionId: "once" },
    ...Array.from({ length: 3 }, () => ({ outcome: "cancelled" })),
  ]);
});

test("process exit and malformed output reject all pending requests and clean up MCP", async (t) => {
  fixture(t);
  for (const method of ["crash", "invalid"]) {
    const connection = await openConnection(t);
    const pending = connection.request("hang", {});
    const failed = connection.request(method, {});
    await Promise.all([assert.rejects(pending, /ACP|Antigravity/), assert.rejects(failed, /ACP|Antigravity/)]);
    await assert.rejects(connection.request("echo", {}), /closed/);
    await assert.rejects(fetch(connection.mcpServer.url));
  }
});

test("a live child process error does not acknowledge transport shutdown", async (t) => {
  fixture(t);
  const connection = await createAcpConnection(root, noopCallbacks);
  let child;
  const kill = t.mock.method(ChildProcess.prototype, "kill", function () {
    child = this;
    this.emit("error", Object.assign(new Error("fixture kill denied"), { code: "EPERM" }));
    return false;
  });
  let stopped = false;
  const processClosed = connection.stopped.then(() => { stopped = true; });
  try {
    await assert.rejects(connection.close(), /Could not confirm agy ACP exited/);
    assert.equal(stopped, false);
  } finally {
    kill.mock.restore();
    if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, "close");
      child.kill("SIGKILL");
      await exited;
    }
  }
  await processClosed;
});

test("startup failure and absent executable reject without exposing stderr", async (t) => {
  fixture(t, "exit");
  await assert.rejects(createAcpConnection(root, noopCallbacks), /ACP|Antigravity/);
  process.env.AGY_ACP_BIN = join(root, "missing-executable");
  await assert.rejects(createAcpConnection(root, noopCallbacks), /Unable to start agy ACP/);
});

test("a working directory that does not exist or is not accessible rejects before agy starts", async (t) => {
  fixture(t);
  const file = join(root, "file"), locked = join(root, "locked");
  writeFileSync(file, "");
  mkdirSync(locked, { mode: 0o600 });
  t.after(() => chmodSync(locked, 0o700));
  for (const [cwd, message] of [[join(root, "missing"), "does not exist"], [file, "does not exist"], [join(file, "below"), "does not exist"], ...(process.getuid?.() === 0 ? [] : [[locked, "is not accessible"], [join(locked, "child"), "is not accessible"]])])
    await assert.rejects(createAcpConnection(cwd, noopCallbacks), { message: `Working directory ${message}: ${cwd}\nCannot start Antigravity.` });
});

test("provider environment overrides reach the child and cancellation interrupts startup", { timeout: 3000 }, async (t) => {
  fixture(t);
  const controller = new AbortController();
  let started = false;
  const pending = createAcpConnection(root, {
    update(params) { if (params.started) { started = true; controller.abort(); } },
    tool: async () => ({ content: [] }),
  }, [], { ACP_FIXTURE_MODE: "silent" }, controller.signal);
  await assert.rejects(pending, /startup aborted/);
  assert.equal(started, true);
  assert.equal(process.env.ACP_FIXTURE_MODE, undefined);
});

test("bridge.reset aborts createAcpConnection startup and cleans up child and MCP server", { timeout: 3000 }, async (t) => {
  fixture(t);
  const childStarted = deferred();
  let observedSignal;
  const bridge = createAntigravityBridge({
    cwd: () => root,
    connect(cwd, handlers, tools, env, signal, profile) {
      observedSignal = signal;
      return createAcpConnection(cwd, {
        ...handlers,
        update(params) {
          if (params.started) childStarted.resolve();
          handlers.update(params);
        },
      }, tools, env, signal, profile);
    },
  });
  t.after(() => bridge.reset());
  const stream = bridge.streamSimple(model, { messages: [user("hello")] }, { env: { ACP_FIXTURE_MODE: "silent" } });
  await childStarted.promise;
  assert.equal(observedSignal?.aborted, false);
  await bridge.reset();
  assert.equal(observedSignal?.aborted, true);
  const answer = await stream.result();
  assert.equal(answer.stopReason, "error");
});

test("prompt timeout is an idle watchdog that refreshes on matching session activity", async (t) => {
  fixture(t);
  const connection = await openConnection(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rejected = assert.rejects(connection.request("session/prompt", { sessionId: "idle", wait: true }, { timeoutMs: 100 }),
    { name: "AbortError", message: "Antigravity request timed out." });
  await connection.request("echo", {});
  t.mock.timers.tick(80);
  await connection.request("activity", { sessionId: "idle" });
  t.mock.timers.tick(80);
  assert.deepEqual(await connection.request("echo", { alive: true }), { alive: true });
  await connection.request("activity", { sessionId: "other" });
  t.mock.timers.tick(20);
  await assert.rejects(connection.request("echo", {}), /closed/);
  await rejected;
  t.mock.timers.tick(2000);
  t.mock.timers.reset();
  await new Promise((resolve) => setTimeout(resolve, 100));
});

test("tool execution suspends the watchdog and continuation updates its resumed interval", async (t) => {
  fixture(t);
  const toolStarted = deferred(), toolRelease = deferred();
  const connection = await openConnection(t, {
    update() {}, tool: async () => { toolStarted.resolve(); return toolRelease.promise; },
  }, tools);
  const { client } = await connectMcpClient(t, connection);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rejected = assert.rejects(connection.request("session/prompt", { sessionId: "parked", wait: true }, { timeoutMs: 100 }), { message: "Antigravity request timed out." });
  await connection.request("echo", {});
  const toolResult = client.callTool({ name: "echo", arguments: { value: "hello" } }, undefined, { timeout: 2_000_000 });
  await toolStarted.promise;
  t.mock.timers.tick(600_001);
  assert.deepEqual(await connection.request("echo", { alive: true }), { alive: true });
  connection.setPromptWatchdog("parked", { timeoutMs: 50 });
  t.mock.timers.tick(600_001);
  assert.deepEqual(await connection.request("echo", {}), {});
  toolRelease.resolve({ content: [] });
  await toolResult;
  t.mock.timers.tick(40);
  assert.deepEqual(await connection.request("echo", {}), {});
  t.mock.timers.tick(10);
  await rejected;
  t.mock.timers.tick(2000);
  t.mock.timers.reset();
  await new Promise((resolve) => setTimeout(resolve, 100));
});

test("cancel sends a notification and preserves the original prompt terminal response", async (t) => {
  fixture(t);
  const updates = [];
  const connection = await openConnection(t, { update: event => updates.push(event), tool: async () => ({ content: [] }) });
  const prompt = connection.request("session/prompt", { sessionId: "cancel", wait: true });
  await waitForTransport(() => updates.some(event => event.waiting));
  connection.cancel("cancel");
  assert.deepEqual(await prompt, { stopReason: "cancelled" });
  assert.deepEqual(updates.find(event => event.cancelReceived), { sessionId: "cancel", cancelReceived: true, hadId: false });
  assert.deepEqual(await connection.request("session/close", { sessionId: "cancel" }), {});
  assert.throws(() => connection.cancel("cancel"), /no active prompt/);
});

test("a tool call agy gives up on aborts the signal the tool callback gets; an answered call or a closed connection does not", { timeout: 5000 }, async (t) => {
  fixture(t);
  const calls = [];
  const connection = await openConnection(t, {
    update() {}, tool: async (_name, args, abandoned) => {
      const call = { aborted: false, began: deferred() };
      abandoned.addEventListener("abort", () => { call.aborted = true; }, { once: true });
      calls.push(call); call.began.resolve();
      return args.answer ? { content: [{ type: "text", text: "ok" }] } : new Promise(() => {});
    },
  }, [tool]);
  const headers = Object.fromEntries(connection.mcpServer.headers.map(({ name, value }) => [name, value]));
  const post = (args) => {
    const req = httpRequest(connection.mcpServer.url, { method: "POST", headers: { ...headers, Accept: "application/json, text/event-stream", "Content-Type": "application/json" } });
    const answered = new Promise((resolve, reject) => {
      req.on("response", (res) => { let body = ""; res.setEncoding("utf8"); res.on("data", (d) => { body += d; }); res.on("end", () => resolve({ status: res.statusCode, body })); });
      req.on("error", reject);
    });
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: args } }));
    return { req, answered };
  };
  // As agy does at its limit: the call's HTTP request is closed before an answer.
  const given = post({}); given.answered.catch(() => {});
  await until(() => calls.length === 1); await calls[0].began.promise;
  given.req.destroy();
  await until(() => calls[0].aborted);
  const answered = await post({ answer: true }).answered;
  assert.equal(answered.status, 200);
  assert.deepEqual(JSON.parse(answered.body).result, { content: [{ type: "text", text: "ok" }] });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls[1].aborted, false);
  post({}).answered.catch(() => {});
  await until(() => calls.length === 3); await calls[2].began.promise;
  connection.close(); await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls[2].aborted, false);
});

test("cancel deadline survives a parked MCP request and late prompt activity", async (t) => {
  fixture(t, "cancel-silent");
  const began = deferred(), result = deferred();
  const connection = await openConnection(t, {
    update() {}, tool: async () => { began.resolve(); return result.promise; },
  }, [tool]);
  const { client } = await connectMcpClient(t, connection);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rejected = assert.rejects(connection.request("session/prompt", { sessionId: "parked", wait: true }, { timeoutMs: 0 }),
    { name: "AbortError", message: "Antigravity cancellation timed out" });
  await connection.request("echo", {});
  const call = client.callTool({ name: "echo", arguments: {} }, undefined, { timeout: 2_000_000 }).catch(() => {});
  await began.promise;
  connection.cancel("parked");
  await connection.request("activity", { sessionId: "parked" });
  t.mock.timers.tick(29_999);
  await connection.request("activity", { sessionId: "parked" });
  assert.equal(connection.closed, false);
  t.mock.timers.tick(1);
  await rejected;
  result.resolve({ content: [] });
  await call;
  t.mock.timers.tick(2000);
  t.mock.timers.reset();
});

test("zero disables the prompt watchdog but leaves ordinary RPC deadlines independent", async (t) => {
  fixture(t);
  const connection = await openConnection(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const prompt = assert.rejects(connection.request("session/prompt", { sessionId: "disabled", wait: true }, { timeoutMs: 0 }), { message: "Antigravity request timed out." });
  await connection.request("echo", {});
  t.mock.timers.tick(1_200_000);
  assert.deepEqual(await connection.request("echo", {}), {});
  const rpc = assert.rejects(connection.request("hang", {}), { message: "Antigravity request timed out." });
  t.mock.timers.tick(29_999);
  assert.deepEqual(await connection.request("echo", {}), {});
  t.mock.timers.tick(1);
  await Promise.all([rpc, prompt]);
  t.mock.timers.tick(2000);
  t.mock.timers.reset();
  await new Promise((resolve) => setTimeout(resolve, 100));
});

test("abort closes a pending prompt and a pre-aborted request is never sent", async (t) => {
  fixture(t);
  const connection = await openConnection(t);
  await assert.rejects(connection.request("echo", {}, { signal: AbortSignal.abort() }), /aborted/);
  assert.deepEqual(await connection.request("echo", {}), {});
  const controller = new AbortController();
  const prompt = assert.rejects(connection.request("session/prompt", { sessionId: "abort", wait: true }, { timeoutMs: 0, signal: controller.signal }), /aborted/);
  controller.abort();
  await prompt;
  connection.setPromptWatchdog("abort", { timeoutMs: 1 });
  await assert.rejects(connection.request("echo", {}), /closed/);
});

test("startup has a bounded initialization deadline", async (t) => {
  fixture(t, "silent");
  const ready = deferred();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = createAcpConnection(root, { update: () => ready.resolve(), tool: async () => ({ content: [] }) });
  const rejected = assert.rejects(pending, { message: "Antigravity request timed out." });
  await ready.promise;
  t.mock.timers.tick(30_000);
  await rejected;
  t.mock.timers.reset();
});

function provider() {
  let config;
  registerAntigravity({ registerProvider(id, value) { if (id === "antigravity") config = value; }, on() {} });
  return config;
}

const context = (extra = {}) => ({ allowNetwork: false, signal: new AbortController().signal, publish: async () => true, ...extra });

test("offline startup restores the cached catalog without starting agy", async (t) => {
  fixture(t, undefined, { error: true });
  const config = provider();
  await assert.rejects(config.refreshModels(context({ allowNetwork: true, signal: AbortSignal.abort() })), /abort/i);
  assert.deepEqual(config.models, []);
  const cached = { id: "gemini-4-argon", name: "Cached", provider: "antigravity", api: "antigravity" };
  const rejected = ["default", "claude-opus-5-5", "gpt-oss-120b-medium", "Gemini-test", "gemini-", "gemini-unknown"];
  const restored = await config.refreshModels(context({ stored: { checkedAt: 0, models: [cached,
    ...rejected.map(id => ({ ...cached, id })), { ...cached, id: "gemini-wrong-provider", provider: "other" },
  ] } }));
  assert.deepEqual(restored.map(model => [model.id, model.name]), [["gemini-4-argon", "Gemini 4 Argon"]]);
  const google = ai.getModels("google").find(model => model.id === cached.id);
  assert.equal(restored[0].contextWindow, google.contextWindow);
  assert.equal(restored[0].maxTokens, google.maxTokens);
  assert.equal(restored[0].reasoning, false);
  assert.ok(restored.every(model => model.compat?.supportsMidConvoSystemMessages === false));
  assert.deepEqual(await config.refreshModels(context()), []);
});

test("cached Gemini models use calibrated native windows and verified ACP thinking levels", async () => {
  const ids = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"];
  const restored = await provider().refreshModels(context({ stored: { models: ids.map(id => ({ id, provider: "antigravity" })) } }));
  for (const entry of restored) {
    const google = ai.getModels("google").find(model => model.id === entry.id);
    assert.equal(entry.name, google.name);
    assert.equal(entry.contextWindow, entry.id === "gemini-4-hydrogen" ? 256000 : 512000);
    assert.equal(entry.maxTokens, google.maxTokens);
    assert.deepEqual(entry.thinkingLevelMap, google.thinkingLevelMap);
    assert.deepEqual(ai.getSupportedThinkingLevels(entry), entry.id === "gemini-4-carbon"
      ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh"]);
  }
});

test("refresh discovers grouped model choices, deduplicates IDs and persists metadata only", async (t) => {
  fixture(t, undefined, { sessionId: "discovery", configOptions: [{ id: "model_id", type: "select", category: "model", options: [
    { value: "gemini-4-argon", name: "First" }, { group: "Other", options: [{ value: "gemini-two", name: "Second" }, { value: "gemini-4-argon", name: "Duplicate" }] },
    ...["default", "claude-opus-5-5", "gpt-oss-120b-medium", "gemini-"].map(value => ({ value, name: value })),
  ] }], models: { availableModels: [{ modelId: "legacy", name: "Ignored" }] } });
  const publications = [];
  const models = await provider().refreshModels(context({ allowNetwork: true, publish: async value => { publications.push(value); return true; } }));
  assert.deepEqual(models.map(model => [model.id, model.name]), [["gemini-4-argon", "Gemini 4 Argon"]]);
  assert.ok(models.every(model => model.compat?.supportsMidConvoSystemMessages === false));
  assert.equal(publications.length, 1);
  assert.deepEqual(publications[0].persist.models.map(model => model.id), ["gemini-4-argon"]);
  assert.ok(publications[0].persist.models.every(model => model.provider === "antigravity" && model.api === "antigravity"));
  assert.ok(!JSON.stringify(publications).includes("discovery"));
});

test("refresh supports legacy availableModels and leaves cache untouched on authentication or empty catalog errors", async (t) => {
  fixture(t, undefined, { sessionId: "legacy", models: { availableModels: [{ modelId: "gemini-4-carbon", name: "Legacy" }, { modelId: "gemini-legacy", name: "Unknown" }, { modelId: "claude-opus-5-5", name: "Excluded" }] } });
  assert.deepEqual((await provider().refreshModels(context({ allowNetwork: true }))).map(model => model.id), ["gemini-4-carbon"]);
  for (const session of [{ error: true }, { sessionId: "empty" }, { models: { availableModels: [{ modelId: "claude-opus-5-5" }] } }]) {
    fixture(t, undefined, session);
    let published = false;
    await assert.rejects(provider().refreshModels(context({ allowNetwork: true, publish: async () => { published = true; return true; } })), session.error ? /Antigravity is not signed in\. Run `agy` on the machine running Pi to sign in\./ : /did not advertise any models/);
    assert.equal(published, false);
  }
});

test("native runtime refresh discovers real IDs and registers only antigravity", async (t) => {
  fixture(t, undefined, { configOptions: [{ id: "model", type: "select", options: [{ value: "gemini-4-neon", name: "Different display label" }, { value: "gemini-unknown", name: "Unknown" }] }] });
  const runtime = await createTestModelRuntime();
  const handlers = new Map();
  registerAntigravity({ registerProvider: (id, config) => runtime.registerProvider(id, config), on: (event, handler) => handlers.set(event, handler) });
  handlers.get("session_start")({ reason: "reload" }, { cwd: process.cwd(), modelRegistry: runtime, sessionManager: { getSessionId: () => "catalog-reload-test" }, ui: { notify() {} } });
  t.after(() => handlers.get("session_shutdown")());
  await runtime.refresh({ allowNetwork: false });
  assert.deepEqual(runtime.getModels("antigravity").map(model => model.id), []);
  const result = await runtime.refresh({ providers: ["antigravity"], allowNetwork: true });
  assert.equal(result.errors.size, 0);
  const model = runtime.getModel("antigravity", "gemini-4-neon");
  assert.equal(model.name, "Gemini 4 Neon");
  assert.equal(model.provider, "antigravity");
  assert.deepEqual(runtime.getModels("antigravity").map(model => model.id), ["gemini-4-neon"]);
  assert.ok(runtime.getAvailableSnapshot().some(model => model.provider === "antigravity" && model.id === "gemini-4-neon"));
  // Re-registering on the shared runtime (as an in-process child session does) must keep cached models synchronously.
  t.after(() => { delete globalThis[Symbol.for("pi-custom:antigravity-models")]; });
  registerAntigravity({ registerProvider: (id, config) => runtime.registerProvider(id, config), on() {} });
  assert.equal(runtime.getModel("antigravity", "gemini-4-neon")?.id, "gemini-4-neon");
  assert.ok(runtime.getAvailableSnapshot().some(model => model.provider === "antigravity" && model.id === "gemini-4-neon"));
  // A superseded refresh whose publish() is rejected must not overwrite the cached models.
  fixture(t, undefined, { configOptions: [{ id: "model", type: "select", options: [{ value: "gemini-4-carbon", name: "Stale" }] }] });
  await provider().refreshModels(context({ allowNetwork: true, publish: async () => false }));
  assert.deepEqual(provider().models.map(model => model.id), ["gemini-4-neon"]);
});

test("native refresh failures warn using structured authentication codes without upstream secrets", async (t) => {
  for (const [code, expectedCode] of [[-32000, -32000], [-32603, -32603], ["-32000", "-32000"],
    ["secret-upstream", undefined], [{ detail: "secret-upstream" }, undefined]]) {
    fixture(t, undefined, { error: true, errorCode: code });
    const notices = [];
    const { provider: config } = registerAntigravitySession(t, registerAntigravity, {
      id: "catalog-error-test", cwd: process.cwd(), notices,
    });
    const message = code === -32000 ? "Antigravity is not signed in. Run `agy` on the machine running Pi to sign in."
      : expectedCode === undefined ? "Antigravity request failed" : `Antigravity request failed (${expectedCode})`;
    await assert.rejects(config.refreshModels(context({ allowNetwork: true })), { code: expectedCode, message });
    assert.deepEqual(notices, [[code === -32000 ? "Could not refresh Antigravity models (not signed in). Run `agy` to sign in." : `Could not refresh Antigravity models (${message}).`, "warning"]]);
    assert.ok(!notices[0][0].includes("secret-upstream"));
  }
});
