import { randomUUID } from "node:crypto";
import { accessSync, appendFileSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { query, type Query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createSession, getProjectDir, getSessionPath } from "cc-session-io";
import {
  calculateCost, createAssistantMessageEventStream, getInitialSystemMessage, getSystemMessageText, getCurrentTools,
  isRetryableAssistantError, resolveTranscript,
  type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { convertPiMessages, toolResultToMcpContent, type McpResult } from "./convert.ts";
import { bindAbort, digest, finishStream, outputFor, projectSystemPrompt } from "./system-prompt.ts";

export interface ClaudeSession { piSessionId: string; sessionId: string; cwd: string; size: number; tip: string; lastUuid?: string; answered?: boolean; delivered?: Record<string, string>; pending?: string[]; }
export interface BridgeState extends Partial<ClaudeSession> { piSessionId: string; points?: ClaudeSession[]; }

const USAGE_CREDITS_ERROR = "Claude Code billing: this provider only allows subscription usage. Some requests may already have been charged. Check claude.ai/settings/usage and ensure usage credits are disabled, then reload Pi before retrying.";
const RESUME_FAILURE = /No conversation found|No message found with message\.uuid|Resume rejected by --resume-drops-turn|Failed to resume session|--resume requires a valid session/;
const REQUEST_RECORDS = new Set(["api-request", "api-request-shape", "api-request-blob"]);
// CONFIRM_MS: how long streamed tool calls wait for Claude Code's record of them before the request fails.
const MAX_POINTS = 32, UNSTREAMED_MS = 5000, CONFIRM_MS = 600_000, failedPoints = new WeakSet<ClaudeSession>();
class ClaudeStop extends Error {}

/** A trace into the file PI_CLAUDE_BRIDGE_TRACE names: event types, ids, times and lengths, never content. */
function fileTrace(path: string | undefined): ((message: string) => void) | undefined {
  if (!path) return;
  return (message) => { try { appendFileSync(path, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 }); } catch {} };
}

function normalizeClaudeError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.startsWith(USAGE_CREDITS_ERROR) || msg.startsWith("Claude Code quota exceeded") || msg.startsWith("context_length_exceeded:")) return msg;
  if (/third-party apps now draw from your extra usage|out of extra usage|draws? from your usage credits/i.test(msg)) return `${USAGE_CREDITS_ERROR} Original error: ${msg}`;
  if (/(?:^|\n)(?:your usage allocation has been disabled by your admin|your group's usage limit is set to \$0|this service is disabled for your org|your seat type doesn't include (?:usage(?: credits)?|extra usage))\b/i.test(msg)) return `Claude Code quota exceeded: ${msg}`;
  return /prompt is too long|context(?:_| )length|context window exceeded|too many input tokens/i.test(msg) ? `context_length_exceeded: ${msg}` : msg;
}
const withApiStatus = (msg: string, status: number | null | undefined) => status === 413 && !msg.startsWith("context_length_exceeded:") ? `context_length_exceeded: ${msg}` : msg;
const queryError = (e: unknown): string => e instanceof ClaudeStop ? e.message : ((m) => /^(?:Claude Code(?:: | billing| quota exceeded)|context_length_exceeded:)/.test(m) ? m : `Claude Code: server_error\n${m}`)(normalizeClaudeError(e));

function subscriptionEnvironment(request: SimpleStreamOptions) {
  const env: Record<string, string | undefined> = { ...process.env, ...request.env, CLAUDE_CODE_ENTRYPOINT: "cli" };
  for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_RETRY_WATCHDOG", "CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS", "CLAUDE_CODE_EXTRA_BODY"]) delete env[k];
  const conflicts = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_FOUNDRY_API_KEY"].filter((n) => env[n]);
  for (const b of ["BEDROCK", "VERTEX", "FOUNDRY", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD", "MANTLE", "GATEWAY"]) if (/^(1|true|yes|on)$/i.test(env[`CLAUDE_CODE_USE_${b}`] ?? "")) conflicts.push(`CLAUDE_CODE_USE_${b}`);
  const headers = Object.entries(request.headers ?? {}).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`).join("\n");
  if ([env.ANTHROPIC_CUSTOM_HEADERS, headers].some((v) => /^\s*(authorization|proxy-authorization|x-api-key)\s*:/im.test(v ?? ""))) conflicts.push("ANTHROPIC_CUSTOM_HEADERS/request.headers authentication");
  if (conflicts.length) throw new Error(`Claude Code billing: subscription-only provider refuses auth/backend overrides: ${conflicts.join(", ")}. Remove these overrides and use Claude Code subscription login.`);
  if (headers) env.ANTHROPIC_CUSTOM_HEADERS = headers;
  return env;
}

function makePromptStream() {
  type Item = { msg: SDKUserMessage; resolve: () => void; reject: (e: Error) => void };
  const queue: Item[] = [];
  let inflight: Item | null = null, wake: (() => void) | null = null, done = false, failure: Error | null = null;
  const kick = () => { wake?.(); wake = null; };
  return {
    stream: (async function* () {
      try {
        while (true) {
          while (!queue.length && !done && !failure) await new Promise<void>((r) => { wake = r; });
          if (failure) throw failure;
          const item = queue.shift();
          if (!item) return;
          inflight = item;
          try { yield item.msg; item.resolve(); } finally { item.reject(new Error("prompt stream closed")); inflight = null; }
        }
      } finally { done = true; }
    })(),
    push: (msg: SDKUserMessage) => failure || done ? Promise.reject(failure ?? new Error("prompt stream closed")) : new Promise<void>((resolve, reject) => { queue.push({ msg, resolve, reject }); kick(); }),
    fail: (error: Error) => { if (failure) return; failure = error; queue.splice(0).forEach((i) => i.reject(error)); inflight?.reject(error); kick(); },
  };
}
const userMessage = (content: SDKUserMessage["message"]["content"], priority?: SDKUserMessage["priority"]): SDKUserMessage => ({ type: "user", message: { role: "user", content } as SDKUserMessage["message"], parent_tool_use_id: null, ...(priority ? { priority } : {}) });
const msgHashCache = new WeakMap<object, { role: unknown; toolCallId: unknown; isError: unknown; content: unknown; blocks?: unknown[]; vals?: unknown[]; hash: string }>();
function hashMessage(m: any): string {
  if (m && typeof m === "object" && !m.sections) {
    const c = msgHashCache.get(m);
    if (c && c.role === m.role && c.toolCallId === m.toolCallId && c.isError === m.isError) {
      if (typeof m.content === "string" && c.content === m.content) return c.hash;
      if (Array.isArray(m.content) && c.blocks && c.blocks.length === m.content.length && c.blocks.every((b, i) => b === m.content[i] && (b as any).type === "text" && c.vals![i] === (b as any).text)) return c.hash;
    }
  }
  const hash = digest({
    role: m.role, sections: m.sections, toolCallId: m.toolCallId, isError: m.isError,
    content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content.map((b: any) =>
      b.type === "text" ? { type: "text", text: b.text } : b.type === "thinking" ? { type: "thinking", thinking: b.thinking, thinkingSignature: b.thinkingSignature, redacted: b.redacted }
        : b.type === "toolCall" ? { type: "toolCall", id: b.id, name: b.name, arguments: b.arguments } : b.type === "image" ? { type: "image", data: b.data, mimeType: b.mimeType } : b),
  });
  if (m && typeof m === "object" && !m.sections) {
    if (typeof m.content === "string") msgHashCache.set(m, { role: m.role, toolCallId: m.toolCallId, isError: m.isError, content: m.content, hash });
    else if (Array.isArray(m.content) && m.content.every((b: any) => b && b.type === "text")) {
      msgHashCache.set(m, { role: m.role, toolCallId: m.toolCallId, isError: m.isError, content: m.content, blocks: m.content.slice(), vals: m.content.map((b: any) => b.text), hash });
    }
  }
  return hash;
}
const isInput = (m: { role: string }) => m.role === "user" || m.role === "system";
const resultDigest = (content: unknown, isError: boolean | undefined) => digest({ content, isError: !!isError });
let prevChain: { hs: string[]; tips: string[] } = { hs: [], tips: [] };
function chain(hs: string[]): string[] {
  let start = 0;
  while (start < hs.length && start < prevChain.hs.length && hs[start] === prevChain.hs[start]) start++;
  const out = start ? prevChain.tips.slice(0, start) : [];
  for (let i = start; i < hs.length; i++) out.push(digest([out.at(-1) ?? "", hs[i]]));
  prevChain = { hs: hs.slice(), tips: out };
  return out;
}
const anchor = (hs: string[]) => ({ size: hs.length, tip: chain(hs).at(-1) ?? "" });
const extendsPoint = (p: ClaudeSession, tips: string[]) => p.size <= tips.length && (p.size === 0 || tips[p.size - 1] === p.tip);
const startsWith = (a: string[], b: string[]) => a.length >= b.length && b.every((v, i) => a[i] === v);

function continues(point: ClaudeSession, messages: any[], tips: string[]): boolean {
  if (!extendsPoint(point, tips)) return false;
  const last = messages[point.size - 1], calls: string[] = last?.role === "assistant" ? last.content.filter((b: any) => b.type === "toolCall").map((b: any) => b.id) : [], suffix = messages.slice(point.size);
  if (point.answered) {
    const start = suffix.findIndex((m) => m.role !== "toolResult"), results = start < 0 ? suffix : suffix.slice(0, start);
    return results.every((m) => calls.includes(m.toolCallId) && (point.delivered?.[m.toolCallId] === undefined || point.delivered[m.toolCallId] === resultDigest(m.content, m.isError))) && suffix.slice(results.length).every(isInput);
  }
  const results = suffix.slice(0, calls.length);
  return results.every((m) => m.role === "toolResult") && calls.every((id) => results.some((m) => m.toolCallId === id)) && suffix.slice(calls.length).every(isInput);
}

function interruption(sessionId: string, cwd: string, configDir: string | undefined, ids: string[]): string | undefined {
  let records: any[];
  try { records = readFileSync(getSessionPath(sessionId, cwd, configDir), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return; }
  const answered = new Set<string>(); let uuid: string | undefined;
  for (const r of records) {
    if (r.type !== "user" || !Array.isArray(r.message?.content)) continue;
    let matched = false;
    for (const b of r.message.content) if (b.type === "tool_result" && ids.includes(b.tool_use_id)) { answered.add(b.tool_use_id); matched = true; }
    if (matched) uuid = r.uuid;
  }
  return answered.size === ids.length ? uuid : undefined;
}

function writePrefixSession(point: ClaudeSession, tail: any[], model: string, configDir: string | undefined): string | undefined {
  let records: any[];
  try { records = readFileSync(getSessionPath(point.sessionId, point.cwd, configDir), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((r) => !REQUEST_RECORDS.has(r.type)); } catch { return; }
  let end = records.findIndex((r) => r.uuid === point.lastUuid), cut = point.lastUuid!;
  if (end < 0) return;
  for (let i = end + 1; i < records.length && records[i].type !== "user" && records[i].type !== "assistant"; i++) if (records[i].parentUuid === cut && typeof records[i].uuid === "string") { cut = records[i].uuid; end = i; }
  const session = createSession({ projectPath: point.cwd, model, claudeDir: configDir });
  session.importMessages(convertPiMessages(tail, model).anthropicMessages);
  const kept = records.slice(0, end + 1).map((r) => r.sessionId ? { ...r, sessionId: session.sessionId } : r);
  const imported = session.records.map((r, i) => i === 0 ? { ...r, parentUuid: cut } : r);
  writeFileSync(session.jsonlPath, [...kept, ...imported].map((r) => JSON.stringify(r) + "\n").join(""), { flag: "wx", mode: 0o600 });
  chmodSync(dirname(session.jsonlPath), 0o700);
  return session.sessionId;
}

/** Throws when `cwd`, where Claude Code would start, is not a directory it can enter. */
function requireWorkingDirectory(cwd: string): void {
  let directory = false;
  const inaccessible = () => new Error(`Working directory is not accessible: ${cwd}\nCannot start Claude Code.`);
  try { directory = statSync(cwd).isDirectory(); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES") throw inaccessible();
    if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
  }
  if (!directory) throw new Error(`Working directory does not exist: ${cwd}\nCannot start Claude Code.`);
  try { accessSync(cwd, constants.X_OK); } catch { throw inaccessible(); }
}

function importSession(history: any[], cwd: string, model: string, configDir: string | undefined): string {
  const dir = getProjectDir(cwd, configDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  const session = createSession({ projectPath: cwd, model, claudeDir: configDir });
  session.importMessages(convertPiMessages(history, model).anthropicMessages);
  session.save(); chmodSync(session.jsonlPath, 0o600);
  return session.sessionId;
}

const samePoint = (a: ClaudeSession, b: ClaudeSession) => a.sessionId === b.sessionId && a.lastUuid === b.lastUuid && a.size === b.size && a.tip === b.tip;
const migrate = (p: ClaudeSession & { prefix?: string[] }): ClaudeSession => { if (!Array.isArray(p.prefix)) return p; const { prefix, ...rest } = p; return { ...rest, ...anchor(prefix) }; };

type RunningQuery = {
  query?: Query; input: ReturnType<typeof makePromptStream>; stream?: AssistantMessageEventStream; output: AssistantMessage; model: Model<any>;
  historyHashes: string[]; configuration: string; ids: Set<string>; streamed: Set<string>; unstreamed: { message: any; block: any }[];
  handlers: Map<string, (r: McpResult) => void>; results: Map<string, McpResult>; blocks: Map<number, { index: number; json: string } | null>;
  sessionId?: string; lastUuid?: string; main: boolean; replay: boolean; initialized?: boolean; failedToLoad?: boolean; cut?: ClaudeSession;
  limitRejected?: boolean; rejected?: string; stopError?: string; streaming?: boolean; timeoutMs?: number; watchdog?: ReturnType<typeof setTimeout>;
  requester?: string; temp?: { sessionId: string; configDir?: string }; cwd: string; stopped: boolean; sawMessage: boolean; responded?: boolean; skipped?: boolean;
  prior?: { output: number; cost: AssistantMessage["usage"]["cost"] }; callOutput: number; expect?: { ids: Set<string>; prefix: string[]; gap: boolean };
  gap?: { point: ClaudeSession; previous?: ClaudeSession; ids: string[] }; interrupted?: { point: ClaudeSession; previous?: ClaudeSession; ids: string[] };
  configDir?: string; generation: number; mainGeneration: number; point?: ClaudeSession; recorded: { uses: Set<string>; results: Set<string> };
  delivered: Map<string, string>; closing?: string; removeAbort?: () => void;
  // Claude Code's records, one per block it keeps: how many blocks besides tool calls each API message has kept, and its
  // tool calls' input. A streamed block it never recorded was dropped, and Claude Code sends the attempt again; `messages`
  // are the streamed ones, `first` where the current one's blocks start.
  kept: Map<string, number>; inputs: Map<string, unknown>; messages: Set<string>; first: number; held?: ReturnType<typeof setTimeout>;
};

export function createClaudeBridge(options: {
  cwd: () => string; sessionId: () => string; save: (state: BridgeState) => void; clear: () => void;
  forkSources: () => ClaudeSession[]; billing?: { error?: string }; query?: typeof query; trace?: (message: string) => void;
}) {
  const trace = options.trace ?? fileTrace(process.env.PI_CLAUDE_BRIDGE_TRACE);
  const runQuery = options.query ?? query, running = new Set<RunningQuery>(), closing = new Map<string, number>(), billing = options.billing ?? {};
  let saved: ClaudeSession | undefined, points: ClaudeSession[] = [], generation = 0, mainGeneration = 0;

  function watch(q: RunningQuery) {
    clearTimeout(q.watchdog);
    if (!q.stream || q.streaming || !q.timeoutMs || q.stopped) return;
    q.watchdog = setTimeout(() => stop(q, new Error(`Claude Code timed out: no response for ${Math.round(q.timeoutMs! / 1000)} seconds.`)), q.timeoutMs);
    q.watchdog.unref?.();
  }
  function terminal(q: RunningQuery, reason: AssistantMessage["stopReason"], error?: string) {
    if (!q.stream) return;
    finishStream(q.stream, q.output, reason, error ? (reason === "error" ? normalizeClaudeError(error) : error) : undefined);
    q.stream = undefined; watch(q);
  }
  function release(q: RunningQuery, reason: string, interrupt = false) {
    const active = q.query; let settled = false;
    const done = () => {
      if (settled) return; settled = true;
      try { active?.close(); } catch {}
      q.input.fail(new Error(reason));
      for (const res of q.handlers.values()) res({ content: [{ type: "text", text: reason }], isError: true });
      q.handlers.clear(); q.results.clear();
    };
    if (interrupt && active) { const t = setTimeout(done, 2000); void active.interrupt().catch(() => {}).finally(() => { clearTimeout(t); done(); }); }
    else done();
    if (q.sessionId && q.query && !q.closing) { q.closing = q.sessionId; closing.set(q.closing, (closing.get(q.closing) ?? 0) + 1); }
    q.removeAbort?.(); running.delete(q);
  }
  function exited(q: RunningQuery) {
    const id = q.closing; q.closing = undefined;
    if (id) closing.get(id)! > 1 ? closing.set(id, closing.get(id)! - 1) : closing.delete(id);
    try { if (q.temp) rmSync(getSessionPath(q.temp.sessionId, q.cwd, q.temp.configDir), { force: true }); } catch {}
  }
  function persist() {
    const main = saved && !failedPoints.has(saved) ? saved : undefined, kept = points.filter((p) => !failedPoints.has(p));
    try { if (main || kept.length) options.save({ ...(main ?? { piSessionId: options.sessionId() }), points: kept }); else options.clear(); }
    catch (e) { trace?.(`state not saved: ${e instanceof Error ? e.message : String(e)}`); }
  }
  function checkpoint(q: RunningQuery, at: { size: number; tip: string }, pending?: string[]) {
    saved = { piSessionId: options.sessionId(), sessionId: q.sessionId!, cwd: q.cwd, ...at, lastUuid: q.lastUuid, ...(pending ? { pending, ...(q.delivered.size ? { delivered: Object.fromEntries(q.delivered) } : {}) } : {}) };
    points = [...points.slice(-(MAX_POINTS - 1)), saved]; persist();
  }
  function settle(q: RunningQuery) {
    const rec = q.expect?.gap ? q.recorded.uses : q.recorded.results;
    if (!q.expect || !q.sessionId || [...q.expect.ids].some((id) => !rec.has(id))) return;
    const previous = saved;
    checkpoint(q, anchor(q.expect.prefix), q.expect.gap ? [...q.expect.ids] : undefined);
    if (q.expect.gap) q.gap = { point: saved!, previous, ids: [...q.expect.ids] };
    q.expect = undefined;
  }
  function stop(q: RunningQuery, error: Error, aborted = false) {
    if (q.stopped) return; q.stopped = true; if (q.held !== undefined) discard(q);
    if (q.gap && saved === q.gap.point) { points = points.filter((p) => p !== q.gap!.point); q.interrupted = q.gap; saved = q.gap.previous; persist(); }
    const loaded = q.point ?? q.cut;
    if (loaded && !q.responded && (q.failedToLoad || RESUME_FAILURE.test(error.message))) {
      failedPoints.add(loaded); if (saved === loaded) saved = undefined; points = points.filter((p) => p !== loaded); persist();
    }
    terminal(q, aborted ? "aborted" : "error", error.message); release(q, error.message, true);
  }
  function attach(q: RunningQuery, stream: AssistantMessageEventStream, signal?: AbortSignal, timeoutMs?: number) {
    q.removeAbort?.(); q.timeoutMs = timeoutMs; q.stopError = undefined; q.output = outputFor(q.model);
    q.stream = stream; q.blocks.clear(); q.first = 0; q.sawMessage = false; q.prior = undefined; q.callOutput = 0;
    stream.push({ type: "start", partial: q.output });
    const abort = () => stop(q, new Error("Claude Code request aborted"), true);
    q.removeAbort = bindAbort(signal, abort); if (signal?.aborted) abort(); watch(q);
  }
  function usage(q: RunningQuery, v: any) {
    if (!v) return;
    const u = q.output.usage;
    if (v.input_tokens !== undefined) u.input = v.input_tokens;
    if (v.output_tokens !== undefined) q.callOutput = v.output_tokens;
    u.output = q.callOutput;
    if (v.cache_read_input_tokens !== undefined) u.cacheRead = v.cache_read_input_tokens;
    if (v.cache_creation_input_tokens !== undefined) u.cacheWrite = v.cache_creation_input_tokens;
    if (v.cache_creation?.ephemeral_1h_input_tokens !== undefined) u.cacheWrite1h = v.cache_creation.ephemeral_1h_input_tokens;
    calculateCost(q.model, u); u.totalTokens = u.input + u.output + u.cacheRead + u.cacheWrite;
    if (q.prior) { u.output += q.prior.output; for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) u.cost[k] += q.prior.cost[k]; }
  }
  function streamEvent(q: RunningQuery, ev: any, names: Map<string, string>) {
    if (!q.stream) return;
    const push = (e: any) => q.stream!.push({ ...e, partial: q.output });
    if (ev.type === "message_start") {
      if (unconfirmed(q)) discard(q);
      q.messages.add(ev.message.id); q.first = q.output.content.length;
      if (q.sawMessage) { q.prior = { output: q.output.usage.output, cost: { ...q.output.usage.cost } }; q.callOutput = 0; }
      q.sawMessage = q.responded = true; q.skipped = false; q.output.responseId = ev.message.id; q.output.responseModel = ev.message.model; usage(q, ev.message.usage);
    } else if (ev.type === "content_block_start") {
      const b = ev.content_block;
      const spec = b.type === "text" ? ["text", { type: "text", text: b.text ?? "" }]
        : b.type === "thinking" ? ["thinking", { type: "thinking", thinking: b.thinking ?? "", thinkingSignature: b.signature ?? "" }]
          : b.type === "redacted_thinking" ? ["thinking", { type: "thinking", thinking: "", thinkingSignature: b.data, redacted: true }]
            : b.type === "tool_use" ? (() => { const name = names.get(b.name); if (!name) { q.blocks.set(ev.index, null); q.skipped = true; return null; } q.ids.add(b.id); q.streamed.add(b.id); return ["toolcall", { type: "toolCall", id: b.id, name, arguments: b.input ?? {} }]; })() : undefined;
      if (spec === null) return; if (!spec) throw new Error(`Claude Code: unsupported content block ${b.type}`);
      const index = q.output.content.push(spec[1] as any) - 1; q.blocks.set(ev.index, { index, json: "" }); push({ type: `${spec[0]}_start`, contentIndex: index });
    } else if (ev.type === "content_block_delta") {
      const entry = q.blocks.get(ev.index); if (entry === null) return; if (!entry) throw new Error(`Claude Code: missing content block ${ev.index}`);
      const block = q.output.content[entry.index] as any, d = ev.delta;
      if (d.type === "signature_delta") { block.thinkingSignature += d.signature; return; }
      const kind = d.type === "text_delta" ? "text" : d.type === "thinking_delta" ? "thinking" : d.type === "input_json_delta" ? "toolcall" : "";
      if (!kind) throw new Error(`Claude Code: unsupported content delta ${d.type}`);
      const delta = kind === "text" ? (block.text += d.text, d.text) : kind === "thinking" ? (block.thinking += d.thinking, d.thinking) : (entry.json += d.partial_json, d.partial_json);
      push({ type: `${kind}_delta`, contentIndex: entry.index, delta });
    } else if (ev.type === "content_block_stop") {
      const entry = q.blocks.get(ev.index); if (!entry) return;
      const b = q.output.content[entry.index]!;
      trace?.(`block ${b.type}${b.type === "toolCall" ? ` ${b.id} json=${entry.json.length}` : ` length=${b.type === "text" ? b.text.length : b.type === "thinking" ? b.thinking.length : 0}`}`);
      if (b.type === "toolCall") { if (entry.json) b.arguments = JSON.parse(entry.json); push({ type: "toolcall_end", contentIndex: entry.index, toolCall: b }); }
      else if (b.type === "text" || b.type === "thinking") push({ type: `${b.type}_end`, contentIndex: entry.index, content: b.type === "text" ? b.text : b.thinking });
    } else if (ev.type === "message_delta") {
      usage(q, ev.usage); const r = ev.delta?.stop_reason;
      if (r) q.output.stopReason = r === "tool_use" ? "toolUse" : r === "max_tokens" || r === "model_context_window_exceeded" ? "length" : "stop";
      if (r === "refusal") {
        const exp = ev.delta.stop_details?.explanation, explained = `Claude declined to answer: ${exp} Rephrase the request or choose another model.`;
        q.stopError = exp && !isRetryableAssistantError({ ...q.output, stopReason: "error", errorMessage: explained }) ? explained : "Claude declined to answer this request. Rephrase the request or choose another model.";
      } else if (r === "sensitive") q.stopError = "Claude stopped because a safety filter flagged the content. Rephrase the request or choose another model.";
      // Claude 5.6 and later: output that never matched a strict schema, to discard and send again, at once, as Claude Code may
      // be waiting on one of its tool calls; Pi retries it, in its words.
      // https://platform.claude.com/docs/en/build-with-claude/structured-outputs/output-that-never-matches
      else if (r === "schema_enforcement_failed") throw new ClaudeStop("Claude's output did not match a strict schema (schema_enforcement_failed); the request can be sent again");
    } else if (ev.type === "message_stop" && q.output.content.some((b) => b.type === "toolCall")) {
      if (!missing(q)) return handOff(q);
      trace?.(`held: no record of ${unrecorded(q).join(",") || "a block"}`);
      q.held = setTimeout(() => { discard(q); stop(q, new Error(`Claude Code did not confirm its tool calls within ${CONFIRM_MS / 1000} seconds.`)); }, CONFIRM_MS);
      q.held.unref?.();
    }
  }
  // Pi runs only the tool calls Claude Code recorded, with the input it recorded: what it also sends over MCP and keeps.
  const unrecorded = (q: RunningQuery) => q.output.content.flatMap((b) => b.type === "toolCall" && !q.recorded.uses.has(b.id) ? [b.id] : []);
  // Whether a block of the current message has no record of Claude Code's.
  const missing = (q: RunningQuery) => {
    const blocks = q.output.content.slice(q.first);
    return blocks.some((b) => b.type === "toolCall" && !q.recorded.uses.has(b.id)) || blocks.filter((b) => b.type !== "toolCall").length > (q.kept.get(q.output.responseId!) ?? 0);
  };
  const unconfirmed = (q: RunningQuery) => q.held !== undefined || missing(q);
  function handOff(q: RunningQuery) {
    clearTimeout(q.held); q.held = undefined;
    for (const b of q.output.content) if (b.type === "toolCall" && q.inputs.has(b.id)) b.arguments = q.inputs.get(b.id) as Record<string, any>;
    q.historyHashes.push(hashMessage(q.output));
    if (q.main && !q.skipped) { q.expect = { ids: new Set(q.ids), prefix: q.historyHashes.slice(), gap: true }; settle(q); }
    terminal(q, "toolUse"); if (q.replay) stop(q, new Error("Claude Code replay ended at a tool call"), true);
  }
  // The current message is an attempt Claude Code dropped: its blocks leave the response, which goes on with the next one.
  function discard(q: RunningQuery) {
    clearTimeout(q.held); q.held = undefined;
    const dropped = q.output.content.splice(q.first);
    for (const b of dropped) if (b.type === "toolCall") q.ids.delete(b.id);
    q.blocks.clear(); q.stopError = undefined;
    trace?.(`discarded ${q.output.responseId ?? "message"}: ${dropped.map((b) => b.type === "toolCall" ? b.id : b.type).join(",")}`);
  }
  function traceMessage(msg: any) {
    if (msg.type === "stream_event") {
      const e = msg.event, b = e.content_block;
      if (e.type === "content_block_delta" || e.type === "content_block_stop") return;
      trace!(`stream ${e.type}${e.message?.id ? ` ${e.message.id}` : ""}${b ? ` ${e.index} ${b.type}${b.id ? ` ${b.id}` : ""}` : ""}${e.delta?.stop_reason ? ` ${e.delta.stop_reason}` : ""}${msg.parent_tool_use_id ? " subagent" : ""}`);
    } else if (msg.type === "assistant") {
      const blocks = (msg.message?.content ?? []).map((b: any) => b.type === "tool_use" ? `tool_use ${b.id} input=${JSON.stringify(b.input ?? {}).length}` : b.type);
      trace!(`record ${msg.message?.id ?? "-"} ${blocks.join(",")}${msg.error ? ` error=${msg.error}` : ""}`);
    } else if (msg.type === "user") {
      const ids = Array.isArray(msg.message?.content) ? msg.message.content.flatMap((b: any) => b.type === "tool_result" ? [b.tool_use_id] : []) : [];
      trace!(`user${ids.length ? ` results ${ids.join(",")}` : ""}`);
    } else trace!(`${msg.type}${msg.subtype ? ` ${msg.subtype}` : ""}`);
  }
  // Blocks Claude Code recorded without streaming them, as one message.
  // Blocks Claude Code recorded without streaming them, one API message after another.
  function replay(q: RunningQuery, names: Map<string, string>, pending: { message: any; block: any }[], stopReason: string) {
    const groups: { message: any; blocks: any[] }[] = [];
    for (const { message, block } of pending) {
      const last = groups.at(-1);
      if (last && (last.message === message || (message.id !== undefined && last.message.id === message.id))) last.blocks.push(block); else groups.push({ message, blocks: [block] });
    }
    for (const { message, blocks } of groups) {
      if (!q.stream) return;
      trace?.(`replay ${message.id ?? "message"}: ${blocks.map((b) => b.type === "tool_use" ? b.id : b.type).join(",")}`);
      streamEvent(q, { type: "message_start", message }, names);
      blocks.forEach((block, idx) => { streamEvent(q, { type: "content_block_start", index: idx, content_block: block }, names); streamEvent(q, { type: "content_block_stop", index: idx }, names); });
      streamEvent(q, { type: "message_delta", delta: { stop_reason: message.stop_reason ?? stopReason }, usage: message.usage }, names); streamEvent(q, { type: "message_stop" }, names);
    }
  }
  async function consume(q: RunningQuery, names: Map<string, string>) {
    try {
      for await (const msg of q.query!) {
        if (q.stopped) return;
        if (q.rejected !== undefined) { const rej = q.rejected; q.rejected = undefined; throw new Error(msg.type === "result" && "api_error_status" in msg ? withApiStatus(rej, msg.api_error_status) : rej); }
        if (msg.type === "stream_event" && !msg.parent_tool_use_id) { if (msg.event.type === "message_start") q.streaming = true; else if (msg.event.type === "message_stop") q.streaming = false; }
        if (trace) traceMessage(msg);
        watch(q);
        if (msg.type === "rate_limit_event") {
          if (msg.rate_limit_info.isUsingOverage === true || msg.rate_limit_info.errorCode === "credits_required") throw new Error(USAGE_CREDITS_ERROR);
          q.limitRejected = msg.rate_limit_info.status === "rejected";
        }
        if (msg.type === "system" && msg.subtype === "init") { q.initialized = true; q.sessionId = msg.session_id; }
        if (msg.type === "user" && !msg.parent_tool_use_id && msg.uuid && Array.isArray(msg.message.content)) {
          const ids = msg.message.content.flatMap((b: any) => b.type === "tool_result" ? [b.tool_use_id] : []);
          if (ids.length) { q.lastUuid = msg.uuid; for (const id of ids) q.recorded.results.add(id); settle(q); }
        }
        if (msg.type === "assistant") {
          q.lastUuid = msg.uuid;
          const id = msg.message?.id, streamed = id !== undefined && q.messages.has(id);
          for (const b of msg.message?.content ?? []) {
            if (b.type !== "tool_use" && id !== undefined) q.kept.set(id, (q.kept.get(id) ?? 0) + 1);
            if (b.type === "tool_use") {
              q.recorded.uses.add(b.id); if (b.input && typeof b.input === "object") q.inputs.set(b.id, b.input);
              if (names.has(b.name) && !q.streamed.has(b.id)) q.unstreamed.push({ message: msg.message, block: b });
            } else if (id !== undefined && !streamed) q.unstreamed.push({ message: msg.message, block: b });
          }
          settle(q);
          if (msg.error) {
            const detail = msg.message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
            const base = `Claude Code: ${msg.error === "unknown" ? "server_error (unknown)" : msg.error}${detail ? `\n${detail}` : ""}`;
            const err = msg.error === "rate_limit" && q.limitRejected === true ? `Claude Code quota exceeded: ${base}` : base;
            if (msg.error !== "invalid_request") throw new Error(err);
            q.rejected = err; continue;
          }
          if (q.held && !missing(q)) handOff(q);
        }
        if (msg.type === "stream_event" && !msg.parent_tool_use_id) {
          // A message Claude Code kept without streaming it, and without a Pi tool call, comes before the next one it streams.
          if (msg.event.type === "message_start" && q.stream && q.unstreamed.length && !q.unstreamed.some(({ block }) => block.type === "tool_use" && names.has(block.name))) {
            const late = q.unstreamed; q.unstreamed = [];
            if (unconfirmed(q)) discard(q);
            replay(q, names, late, "end_turn");
          }
          streamEvent(q, msg.event, names);
        }
        if (msg.type === "result") {
          if (msg.subtype !== "success" || msg.is_error) { q.failedToLoad = !q.initialized; throw new Error(msg.subtype === "success" ? withApiStatus(msg.result, msg.api_error_status) : msg.errors.join("\n")); }
          // What Claude Code kept without streaming it stands in for a streamed attempt it did not keep.
          const late = q.unstreamed.filter(({ block }) => !q.streamed.has(block.id)); q.unstreamed = [];
          // A tool call reaches Pi only at its message's stop (handOff): one left here, or one not recorded, does not; text
          // Claude Code did not record stays only without a replacement.
          const draft = q.held !== undefined || q.output.content.some((b) => b.type === "toolCall");
          if (draft || (late.length && unconfirmed(q))) discard(q);
          if (q.stopError) throw new ClaudeStop(q.stopError);
          if (late.some(({ block }) => block.type === "tool_use") || (draft && !late.length)) throw new Error("Claude Code finished without a complete streamed response");
          if (q.stream && late.length) replay(q, names, late, "end_turn");
          if (q.stopError) throw new ClaudeStop(q.stopError);
          if (!q.stream || !q.sawMessage) throw new Error("Claude Code finished without a complete streamed response");
          q.historyHashes.push(hashMessage(q.output));
          if (q.main && q.sessionId) checkpoint(q, anchor(q.historyHashes));
          trace?.(`completed cacheRead=${q.output.usage.cacheRead} cacheWrite=${q.output.usage.cacheWrite} input=${q.output.usage.input}`);
          q.stopped = true; release(q, "Claude Code query completed"); terminal(q, q.output.stopReason === "length" ? "length" : "stop"); return;
        }
      }
      if (!q.stopped) throw new Error("Claude Code stream ended without a result");
    } catch (error) {
      const msg = queryError(q.rejected !== undefined ? new Error(q.rejected) : error);
      if (msg.startsWith(USAGE_CREDITS_ERROR)) { billing.error = msg; for (const a of [...running]) stop(a, new Error(msg)); } else stop(q, new Error(msg));
    } finally {
      exited(q); const gap = q.interrupted;
      if (gap && q.generation === generation && q.mainGeneration === mainGeneration && saved === gap.previous && q.sessionId) {
        const uuid = interruption(q.sessionId, q.cwd, q.configDir, gap.ids);
        if (uuid) { q.lastUuid = uuid; checkpoint(q, { size: gap.point.size, tip: gap.point.tip }); saved!.answered = true; if (q.delivered.size) saved!.delivered = Object.fromEntries(q.delivered); persist(); }
      }
    }
  }
  const deliverTo = (q: RunningQuery, id: string, res: McpResult) => { const fn = q.handlers.get(id); if (fn) { q.handlers.delete(id); fn(res); } else q.results.set(id, res); };

  async function start(model: Model<any>, context: TranscriptContext, request: SimpleStreamOptions, stream: AssistantMessageEventStream) {
    request.signal?.throwIfAborted();
    if (billing.error) throw new Error(billing.error);
    if (request.fetch) throw new Error("Claude Code uses an SDK subprocess and cannot accept a custom fetch");
    const transcript = resolveTranscript(context, (model.compat as any)?.supportsMidConvoSystemMessages);
    const system = getInitialSystemMessage(transcript.messages), originalPrompt = system ? getSystemMessageText(system) : "";
    const payload = { messages: system ? transcript.messages.slice(1) : transcript.messages, tools: request.toolChoice === "none" ? [] : getCurrentTools(context.messages), systemPrompt: originalPrompt, reasoning: request.reasoning, maxTokens: request.maxTokens ?? model.maxTokens };
    const side = (request as { disableContinuation?: boolean }).disableContinuation === true, isMainSession = !side && request.sessionId === options.sessionId();
    const startedGeneration = generation, startedMainGeneration = mainGeneration;
    const effective = (await request.onPayload?.(payload, model) ?? payload) as typeof payload;
    const { reasoning, maxTokens } = effective;
    const messages = effective.messages.filter((m) => m.role !== "assistant" || (m.stopReason !== "aborted" && m.stopReason !== "error"));
    const tools = effective.tools.slice().sort((a, b) => a.name.localeCompare(b.name)), names = new Map(tools.map((t) => [`mcp__pi__${t.name}`, t.name]));
    const guidance = names.size ? "Use only the Pi tools exposed through MCP. Short tool names in the following instructions refer to their mcp__pi__<name> counterparts." : "No tools are available for this request.";
    const systemPrompt: Options["systemPrompt"] = effective.systemPrompt !== originalPrompt ? effective.systemPrompt
      : await Promise.resolve(system?.sections ? { type: "preset" as const, preset: "claude_code" as const, append: `${guidance}\n\n${projectSystemPrompt(system, names)}` } : originalPrompt);
    request.signal?.throwIfAborted();
    if (generation !== startedGeneration) throw new Error("Pi session context changed before the request started");
    if (billing.error) throw new Error(billing.error);
    const env = subscriptionEnvironment(request), configuration = digest([model.id, systemPrompt, tools, reasoning, maxTokens, request.thinkingBudgets, request.env, request.headers, request.cacheRetention]);
    const incoming = messages.map(hashMessage), tips = chain(incoming);
    const owner = side ? undefined : [...running].find((q) => !q.stream && q.requester === request.sessionId && startsWith(incoming, q.historyHashes));
    const delta = owner ? messages.slice(owner.historyHashes.length) : [], results = delta.filter((m) => m.role === "toolResult"), answers = new Set(results.map((m) => m.toolCallId));
    if (owner && owner.configuration === configuration && delta.every((m) => m.role === "toolResult" || isInput(m))
      && results.length === owner.ids.size && answers.size === owner.ids.size && [...owner.ids].every((id) => answers.has(id))
      && messages.every((m) => m.role !== "toolResult" || !owner.delivered.has(m.toolCallId) || owner.delivered.get(m.toolCallId) === resultDigest(m.content, m.isError))) {
      attach(owner, stream, request.signal, request.timeoutMs);
      if (owner.stopped) return;
      owner.historyHashes = incoming.slice();
      owner.expect = owner.main && !delta.some(isInput) ? { ids: new Set(answers), prefix: incoming, gap: false } : undefined;
      for (const m of convertPiMessages(delta.filter(isInput), owner.model.id).anthropicMessages) await owner.input.push(userMessage(m.content as any, "next"));
      owner.ids.clear();
      for (const m of results) if (!owner.delivered.has(m.toolCallId)) deliverTo(owner, m.toolCallId, { content: toolResultToMcpContent(m.content), isError: m.isError });
      return;
    }
    const cwd = options.cwd(); requireWorkingDirectory(cwd);
    if (!owner && isMainSession && mainGeneration !== startedMainGeneration) throw new Error("Pi session context changed before the request started");
    if (owner) stop(owner, new Error("Pi context changed; rebuilding Claude Code context"));
    else if (isMainSession) for (const s of [...running]) if (s.main && !s.stream) stop(s, new Error("Pi context changed; rebuilding Claude Code context"));

    const main = isMainSession && mainGeneration === startedMainGeneration && ![...running].some((q) => q.main);
    const configDir = request.env?.CLAUDE_CONFIG_DIR, allPoints = () => [...points, ...options.forkSources()].sort((a, b) => b.size - a.size);
    const usable = (p: ClaudeSession) => p.cwd === cwd && continues(p, messages, tips) && existsSync(getSessionPath(p.sessionId, cwd, configDir));
    let promptMessages = messages, prefixCut: ClaudeSession | undefined, resume: string | undefined, resumeSessionAt: string | undefined, fork = false, temp: RunningQuery["temp"];
    let point = main && saved?.piSessionId === options.sessionId() && usable(saved) && !failedPoints.has(saved) && !closing.has(saved.sessionId) ? saved : undefined;
    if (!point) { fork = true; point = allPoints().find((c) => !failedPoints.has(c) && usable(c)); }
    if (point) {
      const suffix = messages.slice(point.size), firstInput = point.answered ? suffix.findIndex((m) => m.role !== "toolResult") : 0;
      promptMessages = firstInput < 0 ? [] : suffix.slice(firstInput); resume = point.sessionId; resumeSessionAt = point.lastUuid;
      if (fork && !main) temp = { sessionId: randomUUID(), configDir };
      trace?.(fork ? "fork: unchanged main history" : "resume: unchanged history");
    } else {
      fork = false;
      const split = messages.findLastIndex((m) => !isInput(m)) + 1, history = messages.slice(0, split); promptMessages = messages.slice(split);
      const cut = main ? allPoints().find((c) => { const last = messages[c.size - 1]; return c.size > 0 && c.size < split && !c.answered && !failedPoints.has(c) && c.cwd === cwd && extendsPoint(c, tips) && !(last?.role === "assistant" && last.content.some((b: any) => b.type === "toolCall")); }) : undefined;
      const prefixed = cut && writePrefixSession(cut, history.slice(cut.size), model.id, configDir);
      if (prefixed) { resume = prefixed; prefixCut = cut; trace?.("prefix: Pi history changed after a resume point"); }
      else if (history.length) { resume = importSession(history, cwd, model.id, configDir); if (!main) temp = { sessionId: resume, configDir }; trace?.("rebuild: Pi history changed or no saved session"); }
      else trace?.("start: empty history");
    }
    const { anthropicMessages } = convertPiMessages(promptMessages, model.id);
    if (anthropicMessages.some((m) => m.role !== "user")) throw new Error("Claude Code resume suffix contains non-user history");
    const prompt = anthropicMessages.flatMap((m) => typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content), input = makePromptStream();
    const q: RunningQuery = {
      input, output: outputFor(model), model, historyHashes: incoming.slice(), configuration,
      ids: new Set(), streamed: new Set(), unstreamed: [], kept: new Map(), inputs: new Map(), messages: new Set(), first: 0, handlers: new Map(), results: new Map(), blocks: new Map(),
      cwd, main, stopped: false, sawMessage: false, callOutput: 0, recorded: { uses: new Set(), results: new Set() }, delivered: new Map(),
      requester: request.sessionId, point, cut: prefixCut, replay: side, sessionId: resume, configDir, generation, mainGeneration, temp,
    };
    running.add(q); attach(q, stream, request.signal, request.timeoutMs);
    if (q.stopped) return;

    const mcp = new McpServer({ name: "pi", version: "1.0.0" }, { capabilities: { tools: {} } });
    const toolList = tools.map((t) => { const s = t.parameters as Record<string, unknown> | undefined; if (!s || s.type !== "object") throw new Error(`${t.name}: MCP tool parameters must be an object schema, got ${JSON.stringify(s)}`); return { name: t.name, description: t.description, inputSchema: s }; });
    const allowed = new Set(toolList.map((t) => t.name));
    mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolList }));
    mcp.server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name; if (!allowed.has(name)) throw new Error(`Unknown tool: ${name}`);
      const id = req.params._meta?.["claudecode/toolUseId"]; if (typeof id !== "string") throw new Error(`${name}: tools/call is missing _meta["claudecode/toolUseId"] — cannot pair the result with its tool call`);
      if (q.stopped) return { content: [{ type: "text", text: "Pi request ended" }], isError: true };
      const ready = q.results.get(id); if (ready) { q.results.delete(id); return { content: ready.content, isError: ready.isError }; }
      const check = () => {
        if (q.stopped || !q.handlers.has(id) || q.ids.has(id)) return;
        if (!q.stream) return void setTimeout(check, UNSTREAMED_MS).unref?.();
        const pending = q.unstreamed.filter(({ block }) => !q.streamed.has(block.id)); q.unstreamed = [];
        if (pending.length) {
          if (q.streaming || unconfirmed(q)) { discard(q); q.streaming = false; }
          replay(q, names, pending, "tool_use");
        }
        if (!q.ids.has(id)) stop(q, new Error(`Claude Code called tool ${id}, which it never sent to Pi`));
      };
      if (!q.ids.has(id)) setTimeout(check, UNSTREAMED_MS).unref?.();
      const { content, isError } = await new Promise<McpResult>((res) => { q.handlers.set(id, res); });
      return { content, isError };
    });

    const mappedEffort = reasoning ? model.thinkingLevelMap?.[reasoning] ?? (reasoning === "minimal" ? "low" : reasoning) : undefined;
    const adaptive = model.compat && "forceAdaptiveThinking" in model.compat && model.compat.forceAdaptiveThinking;
    let thinking: Options["thinking"] = { type: "disabled" }, outputTokens = maxTokens;
    if (reasoning) {
      if (adaptive) thinking = { type: "adaptive", display: "summarized" };
      else {
        const level = reasoning === "xhigh" || reasoning === "max" ? "high" : reasoning;
        const budget = Math.max(1024, request.thinkingBudgets?.[level] ?? { minimal: 1024, low: 2048, medium: 8192, high: 16384 }[level]);
        outputTokens = Math.min(model.maxTokens, Math.max(maxTokens, 1024) + budget);
        thinking = { type: "enabled", budgetTokens: Math.min(budget, Math.max(0, outputTokens - 1024)), display: "summarized" };
      }
    }
    const sdkOptions: Options = {
      cwd, model: model.id, tools: [], mcpServers: tools.length ? { pi: { type: "sdk", name: "pi", instance: mcp } } : {},
      allowedTools: [...names.keys()], permissionMode: "dontAsk", systemPrompt, includePartialMessages: true, verbatimPrompts: true,
      settingSources: [], skills: [], settings: { autoMemoryEnabled: false, claudeMdExcludes: ["**/CLAUDE.md", "**/.claude/rules/**"] },
      env: { ...env, CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "0", ENABLE_TOOL_SEARCH: "false", DISABLE_AUTO_COMPACT: "1", CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(outputTokens), CLAUDE_CODE_SILENT_TURN_REMINDER: "0", CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off", CLAUDE_CODE_ELEGANT_MEADOW: "0", CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384", ...(names.has("mcp__pi__message_user") ? { CLAUDE_CODE_TERMINAL_MCP_TOOLS: "mcp__pi__message_user" } : {}), ...(request.cacheRetention === "none" ? { DISABLE_PROMPT_CACHING: "1" } : {}) },
      extraArgs: { "strict-mcp-config": null }, ...(mappedEffort && adaptive ? { effort: mappedEffort as Options["effort"] } : {}), thinking,
      ...(resume ? { resume, resumeSessionAt, ...(fork ? { forkSession: true, ...(temp ? { sessionId: temp.sessionId } : {}) } : {}) } : { persistSession: main }),
    };
    let consuming = false;
    try {
      q.query = runQuery({ prompt: input.stream, options: sdkOptions });
      const account = await q.query.accountInfo();
      if (q.stopped) return;
      if (account.apiProvider !== "firstParty" || !account.subscriptionType || (account.apiKeySource && !["none", "oauth"].includes(account.apiKeySource))) {
        throw new Error("Claude Code billing: this provider requires a first-party subscription login. Run `claude auth login` with your Claude subscription account.");
      }
      void input.push(userMessage(prompt.length ? prompt as any : "Continue from the conversation and tool results above.")).catch((e) => { if (!q.stopped) stop(q, new Error(queryError(e))); });
      consuming = true; void consume(q, names);
    } catch (error) { stop(q, new Error(queryError(error))); }
    finally { if (!consuming) void Promise.resolve(q.query?.return(undefined)).catch(() => {}).finally(() => exited(q)); }
  }

  return {
    streamSimple(model: Model<any>, context: TranscriptContext, request: SimpleStreamOptions = {}) {
      const stream = createAssistantMessageEventStream();
      void start(model, context, request, stream).catch((error) => {
        const owner = [...running].find((q) => q.stream === stream);
        if (owner) return void stop(owner, error instanceof Error ? error : new Error(String(error)), request.signal?.aborted);
        finishStream(stream, outputFor(model), request.signal?.aborted ? "aborted" : "error", normalizeClaudeError(error));
      });
      return stream;
    },
    restore(state?: BridgeState, inherited: ClaudeSession[] = []) {
      const { points: stored, ...top } = state ?? {};
      let own = "sessionId" in top && top.sessionId ? migrate(top as ClaudeSession) : undefined;
      if (own?.pending) { const uuid = interruption(own.sessionId, own.cwd, undefined, own.pending); const { pending: _, ...rest } = own; own = uuid ? { ...rest, lastUuid: uuid, answered: true } : undefined; }
      const kept = (stored ?? []).map(migrate).filter((p) => !p.pending && !(own && samePoint(p, own)));
      saved = own; points = [...inherited, ...kept, ...(own ? [own] : [])].slice(-MAX_POINTS);
      if (state?.pending || (state as { prefix?: unknown } | undefined)?.prefix) persist();
    },
    points: () => points,
    deliver(toolCallId: string, content: any[], isError: boolean) {
      const q = [...running].find((c) => !c.stream && c.ids.has(toolCallId));
      if (!q || q.delivered.has(toolCallId) || [...q.ids].every((id) => id === toolCallId || q.delivered.has(id))) return;
      q.delivered.set(toolCallId, resultDigest(content, isError));
      if (q.gap && saved === q.gap.point) { saved.delivered = Object.fromEntries(q.delivered); persist(); }
      deliverTo(q, toolCallId, { content: toolResultToMcpContent(content), isError });
    },
    compact() { mainGeneration++; for (const q of [...running]) if (q.main) stop(q, new Error("Pi session context changed"), true); },
    navigate() { generation++; for (const q of [...running]) stop(q, new Error("Pi session context changed"), true); },
    reset() { generation++; for (const q of [...running]) stop(q, new Error("Pi session context changed"), true); saved = undefined; points = []; },
  };
}
