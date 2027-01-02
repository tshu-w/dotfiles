import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AGENT_DEFINITION } from "./agent.ts";
import { bindAbort } from "./system-prompt.ts";

export { AGENT_DEFINITION };
export const isAuthenticationRequired = (e: unknown) => typeof e === "object" && e !== null && "code" in e && e.code === -32000;
export interface AcpTool { name: string; description: string; parameters: any; }
const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v;
export const mcpServerName = (tools: readonly AcpTool[]): string =>
  tools.length ? `pi_${createHash("sha256").update(JSON.stringify([...tools].sort((a, b) => a.name.localeCompare(b.name)).map((t) => [t.name, t.description, canonical(t.parameters)]))).digest("hex").slice(0, 16)}` : "pi";
// `abandoned` aborts when agy gives up on the call before its answer, as at its 3-minute limit per MCP tool call.
export interface AcpCallbacks { update(params: any): void; tool(name: string, args: any, abandoned?: AbortSignal): Promise<{ content: any[]; isError?: boolean }>; }
export interface AcpRequestOptions { timeoutMs?: number; signal?: AbortSignal; }

type PendingRequest = { method: string; sessionId?: string; resolve(v: any): void; reject(e: Error): void; timeoutMs: number; toolWaits: number; sent?: boolean; cancelling?: boolean; timer?: ReturnType<typeof setTimeout>; removeAbort?(): void };

/** Throws when `cwd`, where Antigravity would start, is not a directory it can enter. */
export function requireWorkingDirectory(cwd: string): void {
  let directory = false;
  const inaccessible = () => new Error(`Working directory is not accessible: ${cwd}\nCannot start Antigravity.`);
  try { directory = statSync(cwd).isDirectory(); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES") throw inaccessible();
    if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
  }
  if (!directory) throw new Error(`Working directory does not exist: ${cwd}\nCannot start Antigravity.`);
  try { accessSync(cwd, constants.X_OK); } catch { throw inaccessible(); }
}

export async function createAcpConnection(cwd: string, callbacks: AcpCallbacks, tools: AcpTool[] = [], overrides?: Record<string, string>, signal?: AbortSignal, profile?: { geminiDir: string; historyTarget?: true }) {
  signal?.throwIfAborted();
  requireWorkingDirectory(cwd);
  const env = { ...process.env, ...overrides };
  const agentPath = join(resolve(cwd, profile?.geminiDir || env.GEMINI_HOME || join(env.HOME || homedir(), ".gemini")), "config", "agents", "pi", "agent.md");
  mkdirSync(dirname(agentPath), { recursive: true, mode: 0o700 });
  try { writeFileSync(agentPath, AGENT_DEFINITION, { flag: "wx", mode: 0o600 }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; if (readFileSync(agentPath, "utf8") !== AGENT_DEFINITION) throw new Error(`Existing Antigravity agent conflicts with the Pi bridge: ${agentPath}`); }

  const token = `Bearer ${randomBytes(32).toString("hex")}`, tokenBuf = Buffer.from(token);
  const serverName = mcpServerName(tools), toolPrefix = `mcp_${serverName}_`;
  const byName = new Map(tools.map((t) => [t.name, t])), toolList = tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }));
  const active = new Set<Server>(), pending = new Map<number, PendingRequest>();
  let host = "", closed = false, nextId = 0, killTimer: ReturnType<typeof setTimeout> | undefined;

  function watch(e: PendingRequest) {
    if (e.cancelling) return;
    clearTimeout(e.timer);
    if (closed || ![...pending.values()].includes(e) || !e.timeoutMs || e.toolWaits) return;
    e.timer = setTimeout(() => close(new Error("Antigravity request timed out.")), e.timeoutMs);
  }

  const http = createServer(async (req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== tokenBuf.length || !timingSafeEqual(auth, tokenBuf)) return void res.writeHead(401).end();
    if (req.url !== "/mcp") return void res.writeHead(404).end();
    const server = new Server({ name: serverName, version: "1.0.0" }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, enableDnsRebindingProtection: true, allowedHosts: [host], allowedOrigins: [`http://${host}`] });
    active.add(server);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList }));
    // agy closing the request before its answer gives up on the call; a close of the connection's own is not that.
    const abandoned = new AbortController();
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const tool = byName.get(req.params.name);
      if (!tool) throw new Error("Unknown Pi tool");
      const prompts = [...pending.values()].filter((e) => e.method === "session/prompt");
      for (const e of prompts) { e.toolWaits++; watch(e); }
      try { return await callbacks.tool(tool.name, req.params.arguments ?? {}, abandoned.signal); }
      finally { for (const e of prompts) { e.toolWaits--; watch(e); } }
    });
    const cleanup = () => { active.delete(server); void server.close().catch(() => {}); };
    res.once("close", () => { if (!closed && !res.writableFinished) abandoned.abort(); cleanup(); });
    try { await server.connect(transport); await transport.handleRequest(req, res); }
    catch { if (!res.headersSent) res.writeHead(500).end(); else res.destroy(); cleanup(); }
  });
  await new Promise<void>((res, rej) => { http.once("error", rej); http.listen(0, "127.0.0.1", () => { http.removeListener("error", rej); res(); }); });
  const closeHttp = () => { http.close(); http.closeAllConnections(); };
  if (signal?.aborted) { closeHttp(); signal.throwIfAborted(); }
  const address = http.address();
  if (!address || typeof address === "string") { closeHttp(); throw new Error("Failed to start local Antigravity tool server"); }
  host = `127.0.0.1:${address.port}`;
  const mcpServer = { type: "http" as const, name: serverName, url: `http://${host}/mcp`, headers: [{ name: "Authorization", value: token }] };

  const child = (() => {
    try {
      return spawn(env.AGY_ACP_BIN || "agy", ["acp", ...(profile?.historyTarget ? [] : ["--process-per-session"]), ...(profile ? ["--gemini-dir", profile.geminiDir] : []), "--disable-telemetry", "--include-default-customizations=false", "--agent", "pi"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    } catch (e) { closeHttp(); throw e; }
  })();
  const lines = createInterface({ input: child.stdout }), stopped = new Promise<void>((res) => { child.once("close", () => res()); });
  const shutdown = Promise.race([stopped, new Promise<never>((_, rej) => { child.once("error", () => { if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) rej(new Error("Could not confirm agy ACP exited")); }); })]);
  void shutdown.catch(() => {});

  function close(error = new Error("Antigravity connection closed. Send a new message to continue.")) {
    if (closed) return; closed = true;
    for (const e of pending.values()) { clearTimeout(e.timer); e.removeAbort?.(); e.reject(e.method === "session/prompt" && e.sent ? new DOMException(error.message, "AbortError") : error); }
    pending.clear(); lines.close(); child.stdin.destroy(); child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); killTimer = setTimeout(() => child.kill("SIGKILL"), 2000); killTimer.unref(); }
    for (const s of active) void s.close().catch(() => {});
    active.clear(); closeHttp();
  }
  const send = (message: any) => { if (closed) throw new Error("Antigravity connection closed. Send a new message to continue."); child.stdin.write(`${JSON.stringify(message)}\n`, (err) => { if (err) close(new Error("Failed to write to Antigravity")); }); };
  function request(method: string, params: any, options: AcpRequestOptions = {}): Promise<any> {
    if (closed) return Promise.reject(new Error("Antigravity connection closed. Send a new message to continue."));
    if (options.signal?.aborted) return Promise.reject(new Error("Antigravity request aborted"));
    return new Promise((res, rej) => {
      const id = ++nextId, entry: PendingRequest = { method, sessionId: params?.sessionId, resolve: res, reject: rej, timeoutMs: options.timeoutMs ?? (method === "session/prompt" ? 600_000 : 30_000), toolWaits: 0 };
      pending.set(id, entry);
      const abort = () => close(new Error("Antigravity request aborted"));
      entry.removeAbort = bindAbort(options.signal, abort);
      if (options.signal?.aborted) return abort();
      watch(entry);
      try { send({ jsonrpc: "2.0", id, method, params }); entry.sent = true; } catch { close(new Error("Failed to write to Antigravity")); }
    });
  }

  child.on("error", () => close(new Error("Unable to start agy ACP; check the agy executable")));
  child.stdin.on("error", () => close(new Error("Antigravity input stream failed")));
  child.stdout.on("error", () => close(new Error("Antigravity output stream failed")));
  child.on("exit", (code, sig) => { clearTimeout(killTimer); close(new Error(`agy ACP exited (${sig ?? code})`)); clearTimeout(killTimer); });
  lines.on("close", () => { if (!closed) close(new Error("Antigravity output stream closed")); });
  lines.on("line", (line) => {
    if (closed) return;
    try {
      const m = JSON.parse(line);
      if (!m || m.jsonrpc !== "2.0") throw new Error("Invalid ACP message");
      if (m.method) {
        if (m.id !== undefined) {
          if (m.method === "session/request_permission") {
            const p = m.params, name = p?.toolCall?.name, raw = p?.toolCall?.rawInput;
            const activePrompt = typeof p?.sessionId === "string" && [...pending.values()].some((e) => e.method === "session/prompt" && e.sessionId === p.sessionId);
            const owned = (typeof name === "string" && name.startsWith(toolPrefix) && byName.has(name.slice(toolPrefix.length))) || (name === "call_mcp_tool" && raw?.ServerName === serverName && typeof raw.ToolName === "string" && byName.has(raw.ToolName));
            const allow = activePrompt && owned && p.options?.find((o: any) => o.kind === "allow_once" && typeof o.optionId === "string");
            send({ jsonrpc: "2.0", id: m.id, result: { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } } });
          } else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Client operation denied" } });
        } else if (m.method === "session/update") {
          for (const e of pending.values()) if (e.method === "session/prompt" && e.sessionId === m.params?.sessionId) watch(e);
          callbacks.update(m.params);
        }
      } else {
        const entry = pending.get(m.id);
        if (!entry) return;
        pending.delete(m.id); clearTimeout(entry.timer); entry.removeAbort?.();
        if (m.error) {
          const rc = m.error.code, code = Number.isSafeInteger(rc) || (typeof rc === "string" && /^-?\d{1,16}$/.test(rc)) ? rc : undefined;
          // Upstream text stays out of the message, which error classifiers read; only an invalid-params detail is kept apart.
          const detail = Number(code) === -32602 && typeof m.error.message === "string" ? m.error.message.replace(/[\s\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200) : "";
          entry.reject(Object.assign(new Error(isAuthenticationRequired({ code }) ? "Antigravity is not signed in. Run `agy` on the machine running Pi to sign in." : `Antigravity request failed${code === undefined ? "" : ` (${code})`}`), { code, ...(detail ? { detail } : {}) }));
        } else entry.resolve(m.result);
      }
    } catch { close(new Error("Invalid ACP message or update callback failed")); }
  });

  const abort = () => close(new Error("Antigravity startup aborted")), unbind = bindAbort(signal, abort);
  if (signal?.aborted) abort();
  try {
    const initialized = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "pi", version: "1.0.0" } });
    return {
      request,
      cancel(sessionId: string) {
        const e = [...pending.values()].find((x) => x.method === "session/prompt" && x.sessionId === sessionId);
        if (!e) throw new Error("Antigravity has no active prompt to cancel");
        send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
        e.cancelling = true; clearTimeout(e.timer); e.timer = setTimeout(() => close(new Error("Antigravity cancellation timed out")), 30_000);
      },
      setPromptWatchdog(sessionId: string, options: { timeoutMs?: number }) {
        for (const e of pending.values()) if (e.method === "session/prompt" && e.sessionId === sessionId) { e.timeoutMs = options.timeoutMs ?? 600_000; watch(e); }
      },
      close: () => { close(); return shutdown; }, stopped, get closed() { return closed; }, mcpServer, initialized,
    };
  } catch (error) { close(); await stopped; throw error; }
  finally { unbind?.(); }
}
