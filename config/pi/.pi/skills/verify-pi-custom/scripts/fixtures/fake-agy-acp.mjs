#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const geminiDirIdx = args.indexOf("--gemini-dir");
const geminiDir = geminiDirIdx >= 0 ? args[geminiDirIdx + 1] : process.env.GEMINI_HOME;
const tracePath = process.env.VERIFY_ACP_TRACE;

function varint(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    const v = Number(n & 127n);
    n >>= 7n;
    bytes.push(v | (n ? 128 : 0));
  } while (n);
  return Buffer.from(bytes);
}

function field(tag, value) {
  if (typeof value === "number" || typeof value === "bigint") {
    return Buffer.concat([varint(tag * 8), varint(value)]);
  }
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(tag * 8 + 2), varint(b.length), b]);
}

const blob = (...fields) => Buffer.concat(fields);

function contextMetadata(estimated = 120, maximum = 512000) {
  return blob(
    field(1, estimated),
    field(2, 0),
    field(3, blob(field(1, field(4, estimated)), field(2, estimated))),
    field(4, maximum),
  );
}

function createGenerationBlob(input = 100, output = 20, cacheRead = 0, cacheWrite = 0) {
  const usage = blob(field(2, input), field(3, output), field(4, cacheWrite), field(5, cacheRead));
  const chat = blob(field(4, usage), field(9, field(10, contextMetadata(input + output, 512000))));
  return blob(field(1, chat), field(2, 1), field(2, 2));
}

function writeNativeConversationDb(sessionId, genIndex) {
  if (!geminiDir) throw new Error("fake-agy-acp: missing --gemini-dir / GEMINI_HOME");
  const convDir = join(geminiDir, "antigravity-cli", "conversations");
  mkdirSync(convDir, { recursive: true, mode: 0o700 });
  const dbPath = join(convDir, `${sessionId}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS trajectory_meta (cascade_id TEXT);
      CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);
    `);
    const existing = db.prepare("SELECT COUNT(*) AS n FROM trajectory_meta").get();
    if (!existing || existing.n === 0) {
      db.prepare("INSERT INTO trajectory_meta (cascade_id) VALUES (?)").run(sessionId);
    }
    if (genIndex !== undefined) {
      db.prepare("INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)").run(
        genIndex,
        createGenerationBlob(100, 20, 0, 0),
      );
    }
  } finally {
    db.close();
  }
}

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const pendingClient = new Map();
let nextClientId = 1000;
let activeSessionId = null;
let activeMcp = null;
let genCount = 0;

const trace = {
  argv: args,
  geminiDir,
  initialized: false,
  sessionId: null,
  mcpServerUrl: null,
  mcpUnauthStatus: null,
  mcpAuthStatus: null,
  mcpTools: [],
  permissionForeignOutcome: null,
  permissionOwnedOutcome: null,
  promptCount: 0,
};

function flushTrace() {
  if (tracePath) writeFileSync(tracePath, `${JSON.stringify(trace, null, 2)}\n`);
}

function requestClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++nextClientId;
    pendingClient.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function probeMcp(mcp) {
  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const unauth = await fetch(mcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: initBody,
  });
  trace.mcpUnauthStatus = unauth.status;

  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of mcp.headers ?? []) headers[h.name] = h.value;
  const auth = await fetch(mcp.url, { method: "POST", headers, body: initBody });
  trace.mcpAuthStatus = auth.status;
  if (auth.ok) {
    const payload = await auth.json();
    trace.mcpTools = (payload?.result?.tools ?? []).map((t) => t.name);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!msg.method && msg.id !== undefined) {
    const wait = pendingClient.get(msg.id);
    if (wait) {
      pendingClient.delete(msg.id);
      if (msg.error) wait.reject(new Error(msg.error.message ?? "client error"));
      else wait.resolve(msg.result);
    }
    return;
  }

  try {
    if (msg.method === "initialize") {
      trace.initialized = true;
      flushTrace();
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "fake-agy-acp", version: "1.5.15" },
          agentCapabilities: {
            _meta: { antigravity: { systemPrompt: { append: true } } },
            mcpCapabilities: { http: true },
            promptCapabilities: { image: true, embeddedContext: true },
            sessionCapabilities: { close: {} },
          },
        },
      });
    } else if (msg.method === "session/new") {
      activeSessionId = randomUUID();
      activeMcp = msg.params?.mcpServers?.[0] ?? null;
      trace.sessionId = activeSessionId;
      trace.mcpServerUrl = activeMcp?.url ?? null;
      writeNativeConversationDb(activeSessionId);
      flushTrace();
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: activeSessionId,
          configOptions: [
            {
              id: "model",
              category: "model",
              type: "select",
              options: [{ value: "gemini-4-neon", label: "Gemini 4 Neon" }],
            },
            {
              id: "thinking_level",
              category: "thought_level",
              type: "select",
              options: [
                { value: "low", label: "Low" },
                { value: "medium", label: "Medium" },
                { value: "high", label: "High" },
              ],
            },
          ],
        },
      });
    } else if (msg.method === "session/set_config_option" || msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      trace.promptCount += 1;
      const sid = msg.params?.sessionId ?? activeSessionId;
      if (activeMcp) await probeMcp(activeMcp);

      const foreignPerm = await requestClient("session/request_permission", {
        sessionId: sid,
        toolCall: { name: "shell_exec", rawInput: {} },
        options: [{ optionId: "allow-1", kind: "allow_once" }],
      });
      trace.permissionForeignOutcome = foreignPerm?.outcome?.outcome ?? null;

      if (trace.mcpTools.length > 0) {
        const ownedPerm = await requestClient("session/request_permission", {
          sessionId: sid,
          toolCall: { name: `mcp_${activeMcp?.name ?? "pi"}_${trace.mcpTools[0]}`, rawInput: {} },
          options: [{ optionId: "allow-2", kind: "allow_once" }],
        });
        trace.permissionOwnedOutcome = ownedPerm?.outcome?.outcome ?? null;
      }

      writeNativeConversationDb(sid, genCount++);
      flushTrace();

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ACP_BOUNDARY_OK session=${sid}` } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 120 },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 120 },
        },
      });
    } else if (msg.method === "session/close") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported method: ${msg.method}` } });
    }
  } catch (error) {
    flushTrace();
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
  }
});
