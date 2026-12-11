import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { query, type Query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { createSession, getProjectDir, getSessionPath } from "cc-session-io";
import {
  calculateCost, createAssistantMessageEventStream, getInitialSystemMessage, getSystemMessageText, getCurrentTools, isRetryableAssistantError, resolveTranscript,
  type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { convertPiMessages } from "./convert.js";
import { createToolServer } from "./mcp-server.js";
import { makePromptStream, userMessage, type PromptStream } from "./prompt-stream.js";
import { toolResultToMcpContent, type McpResult } from "./extract-tool-results.js";
import { buildClaudeSystemPrompt } from "./system-prompt.js";
import { ClaudeStop, normalizeClaudeError, queryError, subscriptionEnvironment, typedClaudeError, USAGE_CREDITS_ERROR, withApiStatus } from "./subscription.js";

export interface ClaudeSession {
  piSessionId: string;
  sessionId: string;
  cwd: string;
  size: number;
  tip: string;
  lastUuid?: string;
  answered?: boolean;
  delivered?: Record<string, string>;
  // A tool-gap point waits on these tool calls; Claude Code marks them interrupted once its query ends.
  pending?: string[];
}

export interface BridgeState extends Partial<ClaudeSession> {
  piSessionId: string;
  points?: ClaudeSession[];
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function hashes(messages: any[]): string[] {
  return messages.map((m) => digest({
    role: m.role,
    sections: m.sections,
    toolCallId: m.toolCallId,
    isError: m.isError,
    content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content.map((b: any) => {
      switch (b.type) {
        case "text": return { type: b.type, text: b.text };
        case "thinking": return { type: b.type, thinking: b.thinking, thinkingSignature: b.thinkingSignature, redacted: b.redacted };
        case "toolCall": return { type: b.type, id: b.id, name: b.name, arguments: b.arguments };
        case "image": return { type: b.type, data: b.data, mimeType: b.mimeType };
        default: return b;
      }
    }),
  }));
}

function isInput(message: { role: string }): boolean {
  return message.role === "user" || message.role === "system";
}

function chain(messageHashes: string[]): string[] {
  const out: string[] = [];
  for (const hash of messageHashes) out.push(digest([out.at(-1) ?? "", hash]));
  return out;
}

function anchor(messageHashes: string[]): { size: number; tip: string } {
  return { size: messageHashes.length, tip: chain(messageHashes).at(-1) ?? "" };
}

function extendsPoint(point: ClaudeSession, tips: string[]): boolean {
  return point.size <= tips.length && (point.size === 0 || tips[point.size - 1] === point.tip);
}

function startsWith(history: string[], prefix: string[]): boolean {
  return history.length >= prefix.length && prefix.every((item, index) => history[index] === item);
}

function continues(point: ClaudeSession, messages: any[], tips: string[]): boolean {
  if (!extendsPoint(point, tips)) return false;
  const last = messages[point.size - 1];
  const calls: string[] = last?.role === "assistant" ? last.content.filter((b: any) => b.type === "toolCall").map((b: any) => b.id) : [];
  const suffix = messages.slice(point.size);
  if (point.answered) {
    // Claude Code already answered every call; Pi may lack some results, as after a crash.
    const start = suffix.findIndex((m) => m.role !== "toolResult");
    const results = start < 0 ? suffix : suffix.slice(0, start);
    return results.every((m) => calls.includes(m.toolCallId) && matchesDelivered(point.delivered, m))
      && suffix.slice(results.length).every(isInput);
  }
  const results = suffix.slice(0, calls.length);
  return results.every((m) => m.role === "toolResult") && calls.every((id) => results.some((m) => m.toolCallId === id))
    && suffix.slice(calls.length).every(isInput);
}

function unseen(point: ClaudeSession, messages: any[]): any[] {
  const suffix = messages.slice(point.size);
  if (!point.answered) return suffix;
  const start = suffix.findIndex((m) => m.role !== "toolResult");
  return start < 0 ? [] : suffix.slice(start);
}

function resultDigest(content: unknown, isError: boolean | undefined): string {
  return digest({ content, isError: !!isError });
}

function matchesDelivered(delivered: Record<string, string> | undefined, message: any): boolean {
  const early = delivered?.[message.toolCallId];
  return early === undefined || early === resultDigest(message.content, message.isError);
}

// The last record of Claude Code's own results for `ids`, written when a query stopped at their tool gap.
// Only a record that completes the batch is a resume point.
function interruption(sessionId: string, cwd: string, configDir: string | undefined, ids: string[]): string | undefined {
  let records: any[];
  try {
    records = readFileSync(getSessionPath(sessionId, cwd, configDir), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  } catch {
    return undefined;
  }
  const answered = new Set<string>();
  let uuid: string | undefined;
  for (const r of records) {
    if (r.type !== "user" || !Array.isArray(r.message?.content)) continue;
    const found = r.message.content.filter((b: any) => b.type === "tool_result" && ids.includes(b.tool_use_id));
    if (!found.length) continue;
    for (const b of found) answered.add(b.tool_use_id);
    uuid = r.uuid;
  }
  return answered.size === ids.length ? uuid : undefined;
}

// A cut there would separate tool uses from their results, which the import then drops.
function endsWithToolCalls(message: any): boolean {
  return message?.role === "assistant" && message.content.some((b: any) => b.type === "toolCall");
}

const REQUEST_RECORDS = new Set(["api-request", "api-request-shape", "api-request-blob"]);

// A new session holding Claude Code's records up to the point verbatim, then `tail` imported from Pi,
// so a changed tail keeps the cached prefix. The cut also keeps records that follow the point's
// record on its chain before the next message, such as the prompt snapshot.
function writePrefixSession(point: ClaudeSession, tail: any[], model: string, configDir: string | undefined): string | undefined {
  let records: any[];
  try {
    records = readFileSync(getSessionPath(point.sessionId, point.cwd, configDir), "utf8").split("\n")
      .filter((line) => line.trim()).map((line) => JSON.parse(line)).filter((r) => !REQUEST_RECORDS.has(r.type));
  } catch {
    return undefined;
  }
  let end = records.findIndex((r) => r.uuid === point.lastUuid);
  if (end < 0) return undefined;
  let cut = point.lastUuid!;
  for (let i = end + 1; i < records.length && records[i].type !== "user" && records[i].type !== "assistant"; i++) {
    if (records[i].parentUuid === cut && typeof records[i].uuid === "string") { cut = records[i].uuid; end = i; }
  }
  const session = createSession({ projectPath: point.cwd, model, claudeDir: configDir });
  session.importMessages(convertPiMessages(tail, model).anthropicMessages);
  const kept = records.slice(0, end + 1).map((r) => r.sessionId ? { ...r, sessionId: session.sessionId } : r);
  const imported = session.records.map((r, index) => index === 0 ? { ...r, parentUuid: cut } : r);
  writeFileSync(session.jsonlPath, [...kept, ...imported].map((r) => JSON.stringify(r) + "\n").join(""), { flag: "wx", mode: 0o600 });
  chmodSync(dirname(session.jsonlPath), 0o700);
  return session.sessionId;
}

function importSession(history: any[], cwd: string, model: string, configDir: string | undefined): string {
  const directory = getProjectDir(cwd, configDir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const session = createSession({ projectPath: cwd, model, claudeDir: configDir });
  session.importMessages(convertPiMessages(history, model).anthropicMessages);
  session.save();
  chmodSync(session.jsonlPath, 0o600);
  return session.sessionId;
}

function outputFor(model: Model<any>): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason: "pending", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

interface RunningQuery {
  query?: Query;
  input: PromptStream;
  stream?: AssistantMessageEventStream;
  output: AssistantMessage;
  model: Model<any>;
  history: any[];
  configuration: string;
  ids: Set<string>;
  // Tool uses streamed to Pi, and those Claude Code recorded without streaming them, as after its non-streaming fallback.
  streamed: Set<string>;
  unstreamed: { message: any; block: any }[];
  handlers: Map<string, (result: McpResult) => void>;
  results: Map<string, McpResult>;
  blocks: Map<number, { index: number; json: string } | null>;
  sessionId?: string;
  lastUuid?: string;
  main: boolean;
  replay: boolean;
  initialized?: boolean;
  // An error result before system/init: the CLI failed while loading the session.
  failedToLoad?: boolean;
  cut?: ClaudeSession;
  limitRejected?: boolean;
  // A rejected request, whose result follows with the HTTP status it tells.
  rejected?: string;
  stopError?: string;
  // Inside an API message, whose silence Claude Code's own stream timeout covers.
  streaming?: boolean;
  timeoutMs?: number;
  watchdog?: ReturnType<typeof setTimeout>;
  requester?: string;
  temp?: { sessionId: string; configDir?: string };
  cwd: string;
  stopped: boolean;
  sawMessage: boolean;
  responded?: boolean;
  // The current API message has a tool use Claude Code answers itself, after its message_stop.
  skipped?: boolean;
  prior?: { output: number; cost: AssistantMessage["usage"]["cost"] };
  callOutput: number;
  expect?: { ids: Set<string>; prefix: string[]; gap: boolean };
  // Claude Code marks tool uses as interrupted when their query ends, which drops the turn on resume.
  gap?: { point: ClaudeSession; previous?: ClaudeSession; ids: string[] };
  interrupted?: { point: ClaudeSession; previous?: ClaudeSession; ids: string[] };
  configDir?: string;
  generation: number;
  mainGeneration: number;
  point?: ClaudeSession;
  recorded: { uses: Set<string>; results: Set<string> };
  delivered: Map<string, string>;
  closing?: string;
  removeAbort?: () => void;
}

const MAX_POINTS = 32;
// How long an MCP call for a tool use Pi has not seen waits for its stream events before it is sent from the record.
const UNSTREAMED_MS = 5000;

function samePoint(a: ClaudeSession, b: ClaudeSession): boolean {
  return a.sessionId === b.sessionId && a.lastUuid === b.lastUuid && a.size === b.size && a.tip === b.tip;
}

function migrate(point: ClaudeSession & { prefix?: string[] }): ClaudeSession {
  if (!Array.isArray(point.prefix)) return point;
  const { prefix, ...rest } = point;
  return { ...rest, ...anchor(prefix) };
}

const failedPoints = new WeakSet<ClaudeSession>();
// How Claude Code's print mode reports a session or message it cannot resume.
const RESUME_FAILURE = /No conversation found|No message found with message\.uuid|Resume rejected by --resume-drops-turn|Failed to resume session|--resume requires a valid session/;

export function createClaudeBridge(options: {
  cwd: () => string;
  sessionId: () => string;
  save: (state: BridgeState) => void;
  clear: () => void;
  forkSources: () => ClaudeSession[];
  billing?: { error?: string };
  query?: typeof query;
  trace?: (message: string) => void;
}) {
  const runQuery = options.query ?? query;
  const running = new Set<RunningQuery>();
  const closing = new Map<string, number>();
  let saved: ClaudeSession | undefined;
  let points: ClaudeSession[] = [];
  let generation = 0;
  let mainGeneration = 0;
  const billing = options.billing ?? {};

  function terminal(q: RunningQuery, reason: AssistantMessage["stopReason"], error?: string) {
    if (!q.stream) return;
    q.output.stopReason = reason;
    if (error) q.output.errorMessage = reason === "error" ? normalizeClaudeError(error) : error;
    if (reason === "error" || reason === "aborted") {
      q.stream.push({ type: "error", reason, error: q.output });
    } else {
      q.stream.push({ type: "done", reason: reason as "stop" | "length" | "toolUse", message: q.output });
    }
    q.stream.end();
    q.stream = undefined;
    watch(q);
  }

  function watch(q: RunningQuery) {
    clearTimeout(q.watchdog);
    if (!q.stream || q.streaming || !q.timeoutMs || q.stopped) return;
    const seconds = Math.round(q.timeoutMs / 1000);
    q.watchdog = setTimeout(() => stop(q, new Error(`Claude Code timed out: no response for ${seconds} seconds.`)), q.timeoutMs);
    q.watchdog.unref?.();
  }

  function release(q: RunningQuery, reason: string, interrupt = false) {
    const query = q.query;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      try {
        query?.close();
      } catch {}
      q.input.fail(new Error(reason));
      for (const resolve of q.handlers.values()) resolve({ content: [{ type: "text", text: reason }], isError: true });
      q.handlers.clear();
      q.results.clear();
    };
    // A stopped CLI that sees its tool calls fail goes on to another API call; interrupting it first ends the turn.
    if (interrupt && query) {
      const timer = setTimeout(settle, 2000);
      void query.interrupt().catch(() => {}).finally(() => { clearTimeout(timer); settle(); });
    } else settle();
    if (q.sessionId && q.query && !q.closing) {
      q.closing = q.sessionId;
      closing.set(q.closing, (closing.get(q.closing) ?? 0) + 1);
    }
    q.removeAbort?.();
    running.delete(q);
  }

  // Once the CLI exited: its session may be resumed in place again, and a session made for it alone goes.
  function exited(q: RunningQuery) {
    const id = q.closing;
    q.closing = undefined;
    if (id) closing.get(id)! > 1 ? closing.set(id, closing.get(id)! - 1) : closing.delete(id);
    try {
      if (q.temp) rmSync(getSessionPath(q.temp.sessionId, q.cwd, q.temp.configDir), { force: true });
    } catch {}
  }

  function persist() {
    const main = saved && !failedPoints.has(saved) ? saved : undefined;
    const kept = points.filter((point) => !failedPoints.has(point));
    try {
      if (main || kept.length) options.save({ ...main ?? { piSessionId: options.sessionId() }, points: kept });
      else options.clear();
    } catch (error) {
      options.trace?.(`state not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function checkpoint(q: RunningQuery, at: { size: number; tip: string }, pending?: string[]) {
    const delivered = pending && q.delivered.size ? { delivered: Object.fromEntries(q.delivered) } : {};
    saved = { piSessionId: options.sessionId(), sessionId: q.sessionId!, cwd: q.cwd, ...at, lastUuid: q.lastUuid, ...pending ? { pending } : {}, ...delivered };
    points = [...points.slice(-(MAX_POINTS - 1)), saved];
    persist();
  }

  function settle(q: RunningQuery) {
    const recorded = q.expect?.gap ? q.recorded.uses : q.recorded.results;
    if (!q.expect || !q.sessionId || [...q.expect.ids].some((id) => !recorded.has(id))) return;
    const previous = saved;
    checkpoint(q, anchor(q.expect.prefix), q.expect.gap ? [...q.expect.ids] : undefined);
    if (q.expect.gap) q.gap = { point: saved!, previous, ids: [...q.expect.ids] };
    q.expect = undefined;
  }

  function stop(q: RunningQuery, error: Error, aborted = false) {
    if (q.stopped) return;
    q.stopped = true;
    if (q.gap && saved === q.gap.point) {
      points = points.filter((point) => point !== q.gap!.point);
      q.interrupted = q.gap;
      saved = q.gap.previous;
      persist();
    }
    const loaded = q.point ?? q.cut;
    if (loaded && !q.responded && (q.failedToLoad || RESUME_FAILURE.test(error.message))) {
      failedPoints.add(loaded);
      if (saved === loaded) saved = undefined;
      points = points.filter((point) => point !== loaded);
      persist();
    }
    terminal(q, aborted ? "aborted" : "error", error.message);
    release(q, error.message, true);
  }

  function attach(q: RunningQuery, stream: AssistantMessageEventStream, signal?: AbortSignal, timeoutMs?: number) {
    q.removeAbort?.();
    q.timeoutMs = timeoutMs;
    q.stopError = undefined;
    q.output = outputFor(q.model);
    q.stream = stream;
    q.blocks.clear();
    q.sawMessage = false;
    q.prior = undefined;
    q.callOutput = 0;
    stream.push({ type: "start", partial: q.output });
    const abort = () => stop(q, new Error("Claude Code request aborted"), true);
    signal?.addEventListener("abort", abort, { once: true });
    q.removeAbort = () => signal?.removeEventListener("abort", abort);
    if (signal?.aborted) abort();
    watch(q);
  }

  function usage(q: RunningQuery, value: any) {
    if (!value) return;
    const u = q.output.usage;
    if (value.input_tokens !== undefined) u.input = value.input_tokens;
    if (value.output_tokens !== undefined) q.callOutput = value.output_tokens;
    u.output = q.callOutput;
    if (value.cache_read_input_tokens !== undefined) u.cacheRead = value.cache_read_input_tokens;
    if (value.cache_creation_input_tokens !== undefined) u.cacheWrite = value.cache_creation_input_tokens;
    if (value.cache_creation?.ephemeral_1h_input_tokens !== undefined) u.cacheWrite1h = value.cache_creation.ephemeral_1h_input_tokens;
    calculateCost(q.model, u);
    u.totalTokens = u.input + u.output + u.cacheRead + u.cacheWrite;
    if (q.prior) {
      u.output += q.prior.output;
      for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) u.cost[key] += q.prior.cost[key];
    }
  }

  function streamEvent(q: RunningQuery, event: any, names: Map<string, string>) {
    if (!q.stream) return;
    if (event.type === "message_start") {
      if (q.sawMessage) {
        q.prior = { output: q.output.usage.output, cost: { ...q.output.usage.cost } };
        q.callOutput = 0;
      }
      q.sawMessage = true;
      q.responded = true;
      q.skipped = false;
      q.output.responseId = event.message.id;
      q.output.responseModel = event.message.model;
      usage(q, event.message.usage);
    } else if (event.type === "content_block_start") {
      const b = event.content_block;
      let block: any;
      let kind: "text" | "thinking" | "toolcall";
      if (b.type === "text") { block = { type: "text", text: b.text ?? "" }; kind = "text"; }
      else if (b.type === "thinking") { block = { type: "thinking", thinking: b.thinking ?? "", thinkingSignature: b.signature ?? "" }; kind = "thinking"; }
      else if (b.type === "redacted_thinking") { block = { type: "thinking", thinking: "", thinkingSignature: b.data, redacted: true }; kind = "thinking"; }
      else if (b.type === "tool_use") {
        const name = names.get(b.name);
        // Claude Code answers unknown tool names with its own error result, so the model can retry.
        if (!name) { q.blocks.set(event.index, null); q.skipped = true; return; }
        block = { type: "toolCall", id: b.id, name, arguments: b.input ?? {} };
        q.ids.add(b.id);
        q.streamed.add(b.id);
        kind = "toolcall";
      } else throw new Error(`Claude Code: unsupported content block ${b.type}`);
      const index = q.output.content.push(block) - 1;
      q.blocks.set(event.index, { index, json: "" });
      q.stream.push({ type: `${kind}_start`, contentIndex: index, partial: q.output } as any);
    } else if (event.type === "content_block_delta") {
      const entry = q.blocks.get(event.index);
      if (entry === null) return;
      if (!entry) throw new Error(`Claude Code: missing content block ${event.index}`);
      const block = q.output.content[entry.index] as any;
      const delta = event.delta;
      if (delta.type === "signature_delta") { block.thinkingSignature += delta.signature; return; }
      let kind: string;
      let text: string;
      if (delta.type === "text_delta") { kind = "text"; text = delta.text; block.text += text; }
      else if (delta.type === "thinking_delta") { kind = "thinking"; text = delta.thinking; block.thinking += text; }
      else if (delta.type === "input_json_delta") { kind = "toolcall"; text = delta.partial_json; entry.json += text; }
      else throw new Error(`Claude Code: unsupported content delta ${delta.type}`);
      q.stream.push({ type: `${kind}_delta`, contentIndex: entry.index, delta: text, partial: q.output } as any);
    } else if (event.type === "content_block_stop") {
      const entry = q.blocks.get(event.index);
      if (!entry) return;
      const block = q.output.content[entry.index];
      if (block.type === "toolCall") {
        if (entry.json) block.arguments = JSON.parse(entry.json);
        q.stream.push({ type: "toolcall_end", contentIndex: entry.index, toolCall: block, partial: q.output });
      } else if (block.type === "text") q.stream.push({ type: "text_end", contentIndex: entry.index, content: block.text, partial: q.output });
      else if (block.type === "thinking") q.stream.push({ type: "thinking_end", contentIndex: entry.index, content: block.thinking, partial: q.output });
    } else if (event.type === "message_delta") {
      usage(q, event.usage);
      const reason = event.delta?.stop_reason;
      if (reason) q.output.stopReason = reason === "tool_use" ? "toolUse" : reason === "max_tokens" || reason === "model_context_window_exceeded" ? "length" : "stop";
      if (reason === "refusal") {
        const fixed = "Claude declined to answer this request. Rephrase the request or choose another model.";
        const explained = `Claude declined to answer: ${event.delta.stop_details?.explanation} Rephrase the request or choose another model.`;
        // The model's own words must not read as a transient failure to Pi's retry rules.
        q.stopError = event.delta.stop_details?.explanation && !isRetryableAssistantError({ ...q.output, stopReason: "error", errorMessage: explained }) ? explained : fixed;
      } else if (reason === "sensitive") {
        q.stopError = "Claude stopped because a safety filter flagged the content. Rephrase the request or choose another model.";
      }
    } else if (event.type === "message_stop" && q.output.content.some((b) => b.type === "toolCall")) {
      q.history.push(structuredClone(q.output));
      if (q.main && !q.skipped) { q.expect = { ids: new Set(q.ids), prefix: hashes(q.history), gap: true }; settle(q); }
      terminal(q, "toolUse");
      if (q.replay) stop(q, new Error("Claude Code replay ended at a tool call"), true);
    }
  }

  async function consume(q: RunningQuery, names: Map<string, string>) {
    try {
      for await (const message of q.query!) {
        if (q.stopped) return;
        if (q.rejected !== undefined) {
          const rejected = q.rejected;
          q.rejected = undefined;
          throw new Error(message.type === "result" && "api_error_status" in message ? withApiStatus(rejected, message.api_error_status) : rejected);
        }
        if (message.type === "stream_event" && !message.parent_tool_use_id) {
          if (message.event.type === "message_start") q.streaming = true;
          else if (message.event.type === "message_stop") q.streaming = false;
        }
        watch(q);
        if (message.type === "rate_limit_event" && (message.rate_limit_info.isUsingOverage === true
          || message.rate_limit_info.errorCode === "credits_required")) {
          throw new Error(USAGE_CREDITS_ERROR);
        }
        if (message.type === "rate_limit_event") q.limitRejected = message.rate_limit_info.status === "rejected";
        if (message.type === "system" && message.subtype === "init") {
          q.initialized = true;
          q.sessionId = message.session_id;
        }
        if (message.type === "user" && !message.parent_tool_use_id && message.uuid && Array.isArray(message.message.content)) {
          const ids = message.message.content.flatMap((b: any) => b.type === "tool_result" ? [b.tool_use_id] : []);
          if (ids.length) { q.lastUuid = message.uuid; for (const id of ids) q.recorded.results.add(id); settle(q); }
        }
        if (message.type === "assistant") {
          q.lastUuid = message.uuid;
          for (const b of message.message?.content ?? []) if (b.type === "tool_use") {
            q.recorded.uses.add(b.id);
            if (names.has(b.name) && !q.streamed.has(b.id)) q.unstreamed.push({ message: message.message, block: b });
          }
          settle(q);
          if (message.error) {
            const detail = message.message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
            const error = typedClaudeError(message.error, detail, q.limitRejected === true);
            if (message.error !== "invalid_request") throw new Error(error);
            q.rejected = error;
            continue;
          }
          // Completed assistant records echo the stream; they must never duplicate tool calls. A tool use they alone
          // carry goes to Pi when Claude Code calls it (sendUnstreamed).
        }
        if (message.type === "stream_event" && !message.parent_tool_use_id) streamEvent(q, message.event, names);
        if (message.type === "result") {
          if (message.subtype !== "success" || message.is_error) {
            q.failedToLoad = !q.initialized;
            throw new Error(message.subtype === "success" ? withApiStatus(message.result, message.api_error_status) : message.errors.join("\n"));
          }
          if (q.stopError) throw new ClaudeStop(q.stopError);
          if (!q.stream || !q.sawMessage) throw new Error("Claude Code finished without a complete streamed response");
          q.history.push(structuredClone(q.output));
          if (q.main && q.sessionId) checkpoint(q, anchor(hashes(q.history)));
          options.trace?.(`completed cacheRead=${q.output.usage.cacheRead} cacheWrite=${q.output.usage.cacheWrite} input=${q.output.usage.input}`);
          q.stopped = true;
          release(q, "Claude Code query completed");
          terminal(q, q.output.stopReason === "length" ? "length" : "stop");
          return;
        }
      }
      if (!q.stopped) throw new Error("Claude Code stream ended without a result");
    } catch (error) {
      // A rejection the CLI did not get to give a result for, before it exited or the stream ended, stands.
      const message = queryError(q.rejected !== undefined ? new Error(q.rejected) : error);
      if (message.startsWith(USAGE_CREDITS_ERROR)) {
        billing.error = message;
        for (const active of [...running]) stop(active, new Error(message));
      } else stop(q, new Error(message));
    } finally {
      // Leaving the loop waits for the CLI to exit.
      exited(q);
      reanchor(q);
    }
  }

  // Tool uses Claude Code recorded but never streamed, sent to Pi as one message of their own.
  function sendUnstreamed(q: RunningQuery, names: Map<string, string>) {
    const pending = q.unstreamed.filter(({ block }) => !q.streamed.has(block.id));
    q.unstreamed = [];
    if (!pending.length) return;
    const { message } = pending[0];
    // A streamed message cut off before its message_stop is the attempt Claude Code dropped.
    if (q.streaming) { q.output.content = []; q.ids.clear(); q.streaming = false; }
    streamEvent(q, { type: "message_start", message }, names);
    pending.forEach(({ block }, index) => {
      streamEvent(q, { type: "content_block_start", index, content_block: block }, names);
      streamEvent(q, { type: "content_block_stop", index }, names);
    });
    streamEvent(q, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: message.usage }, names);
    streamEvent(q, { type: "message_stop" }, names);
  }

  // Claude Code answers the tool uses of a stopped query with an interrupted result, which resumes.
  function reanchor(q: RunningQuery) {
    const gap = q.interrupted;
    if (!gap || q.generation !== generation || q.mainGeneration !== mainGeneration || saved !== gap.previous || !q.sessionId) return;
    const uuid = interruption(q.sessionId, q.cwd, q.configDir, gap.ids);
    if (!uuid) return;
    q.lastUuid = uuid;
    checkpoint(q, { size: gap.point.size, tip: gap.point.tip });
    saved!.answered = true;
    if (q.delivered.size) saved!.delivered = Object.fromEntries(q.delivered);
    persist();
  }

  async function start(model: Model<any>, context: TranscriptContext, request: SimpleStreamOptions, stream: AssistantMessageEventStream) {
    request.signal?.throwIfAborted();
    if (billing.error) throw new Error(billing.error);
    if (request.fetch) throw new Error("Claude Code uses an SDK subprocess and cannot accept a custom fetch");
    // Like Pi's native Anthropic path, later system messages stay in place when the model accepts them;
    // the prompt comes from the leading one, so a patch appends to the history instead of changing the prefix.
    const transcript = resolveTranscript(context, (model.compat as any)?.supportsMidConvoSystemMessages);
    const system = getInitialSystemMessage(transcript.messages);
    const originalPrompt = system ? getSystemMessageText(system) : "";
    const payload = {
      messages: system ? transcript.messages.slice(1) : transcript.messages,
      tools: request.toolChoice === "none" ? [] : getCurrentTools(context.messages),
      systemPrompt: originalPrompt,
      reasoning: request.reasoning,
      maxTokens: request.maxTokens ?? model.maxTokens,
    };
    const side = (request as { disableContinuation?: boolean }).disableContinuation === true;
    const isMainSession = !side && request.sessionId === options.sessionId();
    const startedGeneration = generation;
    const startedMainGeneration = mainGeneration;
    const effective = (await request.onPayload?.(payload, model) ?? payload) as typeof payload;
    const { reasoning, maxTokens } = effective;
    const messages = effective.messages.filter((m) =>
      m.role !== "assistant" || (m.stopReason !== "aborted" && m.stopReason !== "error"));
    const tools = effective.tools.slice().sort((a, b) => a.name.localeCompare(b.name));
    const names = new Map(tools.map((tool) => [`mcp__pi__${tool.name}`, tool.name]));
    const systemPrompt = effective.systemPrompt === originalPrompt
      ? await buildClaudeSystemPrompt(system, names)
      : effective.systemPrompt;
    request.signal?.throwIfAborted();
    if (generation !== startedGeneration) throw new Error("Pi session context changed before the request started");
    if (billing.error) throw new Error(billing.error);
    const env = subscriptionEnvironment(request);
    const configuration = digest([model.id, systemPrompt, tools, reasoning, maxTokens, request.thinkingBudgets, request.env, request.headers, request.cacheRetention]);
    const incoming = hashes(messages), tips = chain(incoming);
    const owner = side ? undefined : [...running].find((q) => !q.stream && q.requester === request.sessionId
      && startsWith(incoming, hashes(q.history)));
    const delta = owner ? messages.slice(owner.history.length) : [];
    const results = delta.filter((m) => m.role === "toolResult");
    const answers = new Set(results.map((m) => m.toolCallId));
    if (owner && owner.configuration === configuration
      && delta.every((m) => m.role === "toolResult" || isInput(m))
      && results.length === owner.ids.size && answers.size === owner.ids.size && [...owner.ids].every((id) => answers.has(id))
      && messages.every((m) => m.role !== "toolResult" || !owner.delivered.has(m.toolCallId)
        || owner.delivered.get(m.toolCallId) === resultDigest(m.content, m.isError))) {
      attach(owner, stream, request.signal, request.timeoutMs);
      if (owner.stopped) return;
      owner.history = structuredClone(messages);
      owner.expect = owner.main && !delta.some(isInput) ? { ids: new Set(answers), prefix: incoming, gap: false } : undefined;
      // The stdin write must precede releasing MCP results, so steering reaches this turn.
      for (const message of convertPiMessages(delta.filter(isInput), owner.model.id).anthropicMessages) {
        await owner.input.push(userMessage(message.content as any, "next"));
      }
      owner.ids.clear();
      for (const message of results) {
        if (owner.delivered.has(message.toolCallId)) continue;
        const result = { content: toolResultToMcpContent(message.content), isError: message.isError };
        const resolve = owner.handlers.get(message.toolCallId);
        if (resolve) { owner.handlers.delete(message.toolCallId); resolve(result); }
        else owner.results.set(message.toolCallId, result);
      }
      return;
    }
    if (!owner && isMainSession && mainGeneration !== startedMainGeneration) {
      throw new Error("Pi session context changed before the request started");
    }
    if (owner) stop(owner, new Error("Pi context changed; rebuilding Claude Code context"));
    else if (isMainSession) {
      for (const stale of [...running]) {
        if (stale.main && !stale.stream) stop(stale, new Error("Pi context changed; rebuilding Claude Code context"));
      }
    }

    const main = isMainSession && mainGeneration === startedMainGeneration && ![...running].some((q) => q.main);
    const cwd = options.cwd();
    let promptMessages = messages;
    let prefixCut: ClaudeSession | undefined;
    let resume: string | undefined;
    let resumeSessionAt: string | undefined;
    let fork = false;
    let temp: RunningQuery["temp"];
    const usable = (point: ClaudeSession) => point.cwd === cwd && continues(point, messages, tips)
      && existsSync(getSessionPath(point.sessionId, cwd, request.env?.CLAUDE_CONFIG_DIR));
    // A session whose CLI is still exiting is forked, never resumed in place.
    let point = main && saved?.piSessionId === options.sessionId() && usable(saved) && !failedPoints.has(saved) && !closing.has(saved.sessionId) ? saved : undefined;
    if (!point) {
      fork = true;
      point = [...points, ...options.forkSources()].sort((a, b) => b.size - a.size)
        .find((candidate) => !failedPoints.has(candidate) && usable(candidate));
    }
    if (point) {
      promptMessages = unseen(point, messages);
      resume = point.sessionId;
      resumeSessionAt = point.lastUuid;
      if (fork && !main) temp = { sessionId: randomUUID(), configDir: request.env?.CLAUDE_CONFIG_DIR };
      options.trace?.(fork ? "fork: unchanged main history" : "resume: unchanged history");
    } else {
      fork = false;
      const split = messages.findLastIndex((m) => !isInput(m)) + 1;
      const history = messages.slice(0, split);
      promptMessages = messages.slice(split);
      const cut = main ? [...points, ...options.forkSources()].sort((a, b) => b.size - a.size).find((candidate) =>
        candidate.size > 0 && candidate.size < split && !candidate.answered && !failedPoints.has(candidate)
        && candidate.cwd === cwd && extendsPoint(candidate, tips) && !endsWithToolCalls(messages[candidate.size - 1])) : undefined;
      const prefixed = cut && writePrefixSession(cut, history.slice(cut.size), model.id, request.env?.CLAUDE_CONFIG_DIR);
      if (prefixed) {
        resume = prefixed;
        prefixCut = cut;
        options.trace?.("prefix: Pi history changed after a resume point");
      } else if (history.length) {
        resume = importSession(history, cwd, model.id, request.env?.CLAUDE_CONFIG_DIR);
        if (!main) temp = { sessionId: resume, configDir: request.env?.CLAUDE_CONFIG_DIR };
        options.trace?.("rebuild: Pi history changed or no saved session");
      } else options.trace?.("start: empty history");
    }
    const { anthropicMessages } = convertPiMessages(promptMessages, model.id);
    if (anthropicMessages.some((m) => m.role !== "user")) throw new Error("Claude Code resume suffix contains non-user history");
    const prompt = anthropicMessages.flatMap((m) => typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content);
    const input = makePromptStream();
    const q: RunningQuery = {
      input, output: outputFor(model), model, history: structuredClone(messages), configuration,
      ids: new Set(), streamed: new Set(), unstreamed: [], handlers: new Map(), results: new Map(), blocks: new Map(),
      cwd, main, stopped: false, sawMessage: false, callOutput: 0, recorded: { uses: new Set(), results: new Set() }, delivered: new Map(), requester: request.sessionId, point, cut: prefixCut, replay: side, sessionId: resume,
      configDir: request.env?.CLAUDE_CONFIG_DIR, generation, mainGeneration, temp,
    };
    running.add(q);
    attach(q, stream, request.signal, request.timeoutMs);
    if (q.stopped) return;
    const server = createToolServer("pi", tools.map((tool) => ({
      name: tool.name, description: tool.description, inputSchema: tool.parameters,
      handler: async (id) => {
        if (q.stopped) return { content: [{ type: "text", text: "Pi request ended" }], isError: true };
        const result = q.results.get(id);
        if (result) { q.results.delete(id); return result; }
        // A call Pi has not seen is sent from Claude Code's record, or ends the turn instead of waiting forever.
        // While Pi still runs earlier tools, the call waits for its next request.
        const check = () => {
          if (q.stopped || !q.handlers.has(id) || q.ids.has(id)) return;
          if (!q.stream) return void setTimeout(check, UNSTREAMED_MS).unref?.();
          sendUnstreamed(q, names);
          if (!q.ids.has(id)) stop(q, new Error(`Claude Code called tool ${id}, which it never sent to Pi`));
        };
        if (!q.ids.has(id)) setTimeout(check, UNSTREAMED_MS).unref?.();
        return new Promise<McpResult>((resolve) => { q.handlers.set(id, resolve); });
      },
    })));
    const mappedEffort = reasoning
      ? model.thinkingLevelMap?.[reasoning] ?? (reasoning === "minimal" ? "low" : reasoning)
      : undefined;
    const adaptive = model.compat && "forceAdaptiveThinking" in model.compat && model.compat.forceAdaptiveThinking;
    let thinking: Options["thinking"] = { type: "disabled" };
    let outputTokens = maxTokens;
    if (reasoning) {
      // Claude Code omits thinking text unless asked for summaries.
      if (adaptive) thinking = { type: "adaptive", display: "summarized" };
      else {
        const level = reasoning === "xhigh" || reasoning === "max" ? "high" : reasoning;
        const budget = Math.max(1024, request.thinkingBudgets?.[level] ?? { minimal: 1024, low: 2048, medium: 8192, high: 16384 }[level]);
        outputTokens = Math.min(model.maxTokens, Math.max(maxTokens, 1024) + budget);
        thinking = { type: "enabled", budgetTokens: Math.min(budget, Math.max(0, outputTokens - 1024)), display: "summarized" };
      }
    }
    const sdkOptions: Options = {
      cwd, model: model.id, tools: [], mcpServers: tools.length ? { pi: server } : {},
      allowedTools: [...names.keys()], permissionMode: "dontAsk",
      // Pi's text is sent as written: no "/" command dispatch and no "@path" file expansion.
      systemPrompt, includePartialMessages: true, verbatimPrompts: true,
      settingSources: [], skills: [], settings: { autoMemoryEnabled: false, claudeMdExcludes: ["**/CLAUDE.md", "**/.claude/rules/**"] },
      env: { ...env,
        CLAUDE_CODE_MAX_RETRIES: "0",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "0",
        ENABLE_TOOL_SEARCH: "false", DISABLE_AUTO_COMPACT: "1", CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(outputTokens),
        // No reminders Pi's history lacks, no request-replay records, and Pi's full tool descriptions.
        CLAUDE_CODE_SILENT_TURN_REMINDER: "0", CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off", CLAUDE_CODE_ELEGANT_MEADOW: "0", CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384",
        // Claude Code asks for a visible answer after a turn that ends without text, unless its last successful tool results
        // are of a "terminal" tool; a message_user result is that answer. The setting does not end the turn (SDK 0.3.322).
        ...(names.has("mcp__pi__message_user") ? { CLAUDE_CODE_TERMINAL_MCP_TOOLS: "mcp__pi__message_user" } : {}),
        ...(request.cacheRetention === "none" ? { DISABLE_PROMPT_CACHING: "1" } : {}),
      },
      extraArgs: { "strict-mcp-config": null },
      ...(mappedEffort && adaptive ? { effort: mappedEffort as Options["effort"] } : {}),
      thinking,
      ...(resume ? { resume, resumeSessionAt, ...(fork ? { forkSession: true, ...(temp ? { sessionId: temp.sessionId } : {}) } : {}) } : { persistSession: main }),
    };
    let consuming = false;
    try {
      q.query = runQuery({ prompt: input.stream, options: sdkOptions });
      const account = await q.query.accountInfo();
      if (q.stopped) return;
      if (account.apiProvider !== "firstParty" || !account.subscriptionType
        || (account.apiKeySource && !["none", "oauth"].includes(account.apiKeySource))) {
        throw new Error("Claude Code billing: this provider requires a first-party subscription login. Run `claude auth login` with your Claude subscription account.");
      }
      void input.push(userMessage(prompt.length ? prompt as any : "Continue from the conversation and tool results above."))
        .catch((error) => { if (!q.stopped) stop(q, new Error(queryError(error))); });
      consuming = true;
      void consume(q, names);
    } catch (error) {
      stop(q, new Error(queryError(error)));
    } finally {
      // Without consume, wait here for the CLI to exit.
      if (!consuming) void Promise.resolve(q.query?.return(undefined)).catch(() => {}).finally(() => exited(q));
    }
  }

  return {
    streamSimple(model: Model<any>, context: TranscriptContext, request: SimpleStreamOptions = {}) {
      const stream = createAssistantMessageEventStream();
      void start(model, context, request, stream).catch((error) => {
        const owner = [...running].find((q) => q.stream === stream);
        if (owner) { stop(owner, error instanceof Error ? error : new Error(String(error)), request.signal?.aborted); return; }
        const output = outputFor(model);
        output.stopReason = request.signal?.aborted ? "aborted" : "error";
        output.errorMessage = normalizeClaudeError(error);
        stream.push({ type: "error", reason: output.stopReason, error: output });
        stream.end();
      });
      return stream;
    },
    restore(state?: BridgeState, inherited: ClaudeSession[] = []) {
      const { points: stored, ...top } = state ?? {};
      let own = "sessionId" in top && top.sessionId ? migrate(top as ClaudeSession) : undefined;
      // Pi exited at a tool gap without withdrawing it: resume at Claude Code's interrupted result, or rebuild.
      if (own?.pending) {
        const uuid = interruption(own.sessionId, own.cwd, undefined, own.pending);
        const { pending: _pending, ...rest } = own;
        own = uuid ? { ...rest, lastUuid: uuid, answered: true } : undefined;
      }
      const kept = (stored ?? []).map(migrate).filter((point) => !point.pending && !(own && samePoint(point, own)));
      saved = own;
      points = [...inherited, ...kept, ...own ? [own] : []].slice(-MAX_POINTS);
      if (state?.pending || (state as { prefix?: unknown } | undefined)?.prefix) persist();
    },
    points: () => points,
    deliver(toolCallId: string, content: any[], isError: boolean) {
      const q = [...running].find((candidate) => !candidate.stream && candidate.ids.has(toolCallId));
      if (!q || q.delivered.has(toolCallId)) return;
      if ([...q.ids].every((id) => id === toolCallId || q.delivered.has(id))) return;
      q.delivered.set(toolCallId, resultDigest(content, isError));
      if (q.gap && saved === q.gap.point) {
        saved.delivered = Object.fromEntries(q.delivered);
        persist();
      }
      const result = { content: toolResultToMcpContent(content), isError };
      const resolve = q.handlers.get(toolCallId);
      if (resolve) { q.handlers.delete(toolCallId); resolve(result); }
      else q.results.set(toolCallId, result);
    },
    compact() {
      mainGeneration++;
      for (const q of [...running]) if (q.main) stop(q, new Error("Pi session context changed"), true);
    },
    navigate() {
      generation++;
      for (const q of [...running]) stop(q, new Error("Pi session context changed"), true);
    },
    reset() {
      generation++;
      for (const q of [...running]) stop(q, new Error("Pi session context changed"), true);
      saved = undefined;
      points = [];
    },
  };
}
