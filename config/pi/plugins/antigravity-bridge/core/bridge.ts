import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentTools, getSystemMessageText,
  isContextOverflow, isRetryableAssistantError,
  type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AGENT_DEFINITION, createAcpConnection, mcpServerName, requireWorkingDirectory } from "./transport.ts";
import { HISTORY_IMPORT_POLICY, MAX_PROMPT_TEXT_BYTES, NO_RESULT, PROMPT_TOO_LONG, boundedToolResultText, prepareHistory, replayed, splitPromptText, writeHistory, type ImportLosses } from "./history.ts";
import { createNativeUsageReader, type NativeContextIntegrity, type NativeUsageSnapshot } from "./usage.ts";
import { bindAbort, digest, finishStream, outputFor, projectSystemPrompt } from "./system-prompt.ts";

export const PROVIDER_ID = "antigravity";
const NOT_VERIFIED = "Antigravity could not verify this response. Send a new message to continue.";
// Why, for the log only.
const notVerified = (reason: string) => Object.assign(new Error(NOT_VERIFIED), { reason });
const MCP_LIMIT_EXCEEDED = "Antigravity stopped waiting for this tool after 3 minutes and never saw its result. Check its effects before retrying.";
// agy gives up on an MCP tool call 180 seconds after it made it; an abandonment this late is that limit.
const MCP_LIMIT_MS = 175_000;
const FAILED_AFTER_TOOL = "Antigravity was interrupted after calling a tool and was not retried. Send a new message to continue.";
const routing = (hasTools: boolean, serverName = "pi") => hasTools ? `Use only the Pi tools exposed through MCP. Short tool names in the following instructions refer to their mcp_${serverName}_<name> counterparts.` : "No Pi tools are available for this request.";
const validSessionId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

function countText(text: string): [number, number] {
  if (Buffer.byteLength(text, "utf8") === text.length) return [text.length, 0];
  let ascii = 0, nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) ascii++;
    else { nonAscii++; if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) i++; }
  }
  return [ascii, nonAscii];
}
const textTokens = (text: string) => { const [a, n] = countText(text); return Math.ceil(a / 3.5) + n; };
function blockTokens(content: string | any[], serverName = "pi"): number {
  if (typeof content === "string") return textTokens(content);
  let ascii = 0, nonAscii = 0;
  for (const b of content) {
    if (b.type === "text" || b.type === "toolCall") { const [a, n] = countText(b.type === "text" ? b.text : `mcp_${serverName}_${b.name}${JSON.stringify(b.arguments)}`); ascii += a; nonAscii += n; }
    else if (b.type !== "thinking") ascii += 4800;
  }
  return Math.ceil(ascii / 3.5) + nonAscii;
}
function estimateAdmission(systemPrompt: string, tools: any[], messages: any[], currentPrompt: any[], serverName = "pi"): number {
  let total = textTokens([routing(tools.length > 0, serverName), systemPrompt].filter(Boolean).join("\n\n"));
  if (tools.length) total += textTokens(JSON.stringify(tools.map((t) => ({ name: `mcp_${serverName}_${t.name}`, description: t.description, parameters: t.parameters }))));
  const addUser = (c: string | any[]) => {
    const blocks = typeof c === "string" ? [{ type: "text", text: c }] : c;
    if (blocks.every((b: any) => b.type === "text")) for (const chunk of splitPromptText(blocks.map((b: any) => b.text).join(""))) total += textTokens(chunk);
    else total += blockTokens(blocks, serverName);
  };
  // A call without a result imports with Pi's own (`prepareHistory`).
  const answered = new Set(messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId));
  for (const m of messages) {
    if (m.role === "assistant") for (const b of m.content) if (b.type === "toolCall" && !answered.has(b.id)) total += textTokens(`Encountered error in tool execution: ${NO_RESULT}`);
    if (m.role === "user") addUser(m.content);
    else if (m.role === "toolResult") total += textTokens((m.isError ? "Encountered error in tool execution: " : "") + boundedToolResultText(m.content.map((b: any) => b.type === "text" ? b.text : "[Pi omitted an image]").join("\n"), m.isError));
    else total += blockTokens(m.content, serverName);
  }
  if (currentPrompt.length) addUser(currentPrompt);
  return total;
}

function supportsHistory(version: unknown): boolean {
  if (typeof version !== "string") return false;
  const m = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!m) return false;
  const parts = m.slice(1, 4).map(Number), min = [1, 5, 15];
  if (!parts.every(Number.isSafeInteger)) return false;
  for (let i = 0; i < 3; i++) if (parts[i] !== min[i]) return parts[i]! > min[i]!;
  return !m[4];
}
const historyKey = (messages: any[]) => digest(messages.map(({ role, content, toolCallId, toolName, isError }) => ({ role, content, toolCallId, toolName, isError })));

export function sessionRequest(cwd: string, mcpServer: any, systemPrompt: string, initialized: any, hasTools: boolean) {
  if (initialized?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true) throw new Error("Antigravity ACP requires systemPrompt.append support; upgrade agy (tested with 1.5.6)");
  if (mcpServer && initialized.agentCapabilities.mcpCapabilities?.http !== true) throw new Error("Antigravity ACP does not support HTTP MCP servers");
  return { cwd, mcpServers: mcpServer ? [mcpServer] : [], _meta: { antigravity: { systemPrompt: { append: [routing(hasTools, mcpServer?.name), systemPrompt].filter(Boolean).join("\n\n") }, enabledTools: [] } } };
}
export function promptContent(messages: any[]): any[] {
  return messages.flatMap((m, i) => {
    if (m.role !== "user") throw new Error("ACP continuation requires user input");
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content.map((b: any) => { if (b.type === "text" || b.type === "image") return b; throw new Error(`Unsupported Antigravity input: ${b.type}`); });
    return i > 0 ? [{ type: "text", text: "\n\n" }, ...blocks] : blocks;
  });
}
function checkedPromptBytes(prompt: any[]): number {
  const bytes = prompt.reduce((s, b) => s + (b.type === "text" ? Buffer.byteLength(b.text, "utf8") : 0), 0);
  if (bytes > MAX_PROMPT_TEXT_BYTES) throw new Error(PROMPT_TOO_LONG);
  return bytes;
}
const validBase64 = (data: string) => data.length > 0 && data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data);
function requirePromptInput(prompt: any[]) {
  const image = (b: any) => typeof b.mimeType === "string" && b.mimeType.length > 0 && typeof b.data === "string" && validBase64(b.data.replace(/\s+/g, ""));
  if (prompt.some((b) => b.type === "image" && !image(b)) || !prompt.some((b) => b.type === "image" || b.text.trim().length > 0)) throw new Error("Antigravity cannot send an empty or invalid prompt.");
}

type ContextFailure = Exclude<NativeContextIntegrity, { status: "intact" }>;
export type ContextDiagnostic = { nativeSessionId: string; generationIndex: number; reason: ContextFailure["reason"]; phase: "tool" | "completion" };
class ContextIntegrityError extends Error {
  readonly integrity: ContextFailure;
  constructor(integrity: ContextFailure) { super(integrity.status === "truncated" ? PROMPT_TOO_LONG : integrity.status === "over_budget" ? "Antigravity context window exceeded." : "Antigravity could not verify the conversation context."); this.integrity = integrity; }
}
const probe = (msg: string) => ({ ...outputFor({ api: PROVIDER_ID, provider: PROVIDER_ID, id: "" } as Model<any>), stopReason: "error" as const, errorMessage: msg, timestamp: 0 });
const isOverflow = (msg: string, cw = 0) => isContextOverflow(probe(msg), cw);
const isRecoverable = (msg: string, cw = 0) => { const p = probe(msg); return isRetryableAssistantError(p) || isContextOverflow(p, cw); };
// agy rejects an invalid prompt (-32602) with its reason, such as "Invalid prompt: prompt[1]: image: media exceeds 20MB limit";
// a reason Pi would take for a retryable error or an overflow is left out.
function rejection(error: unknown): Error {
  const e = error instanceof Error ? error : new Error(String(error)), { code, detail } = e as { code?: unknown; detail?: unknown };
  if (Number(code) !== -32602) return e;
  const reason = typeof detail === "string" ? detail.replace(/^Invalid prompt: (?:prompt\[\d+\]: )?/, "") : "";
  const message = `Antigravity rejected the message: ${reason}`;
  return new Error(reason && !isRecoverable(message) ? message : "Antigravity rejected the message.");
}

// `pointers`: the native session's history points to tool results saved for Pi's `read` (`localTools`).
export interface BridgeState { sessionId: string; appDataDir?: string; imported?: true; pointers?: true; configuration: string; historyLength: number; historyKey: string; }
type Connection = Awaited<ReturnType<typeof createAcpConnection>>;
type PendingTool = { id: string; name: string; args: any; declaresToolSummary: boolean; resolve(v: any): void; reject(e: Error): void; emitted: boolean; calledAt: number; abandoned?: AbortSignal };

export function createAntigravityBridge(options: {
  cwd(): string; piSessionId?(): string | undefined; independent?: boolean;
  // Whether Pi's tools run on this machine: an imported tool result too long for agy is then saved for Pi's `read`.
  localTools?(): boolean;
  onImport?(losses: ImportLosses): void; onContextFailure?(message: string, diagnostic?: ContextDiagnostic): void;
  save?(state: BridgeState): boolean | void; claim?(state: BridgeState): boolean;
  connect?: typeof createAcpConnection; usageReader?: typeof createNativeUsageReader;
  // How long agy may sit idle after a turn before its process is stopped; the next turn resumes the native session.
  idleMs?: number;
}) {
  const idleMs = options.idleMs ?? 10 * 60_000;
  let idle: ReturnType<typeof setTimeout> | undefined;
  // Requests of this native session not yet past their setup; a reset forgets those it made stale.
  const starting = new Set<object>();
  // The call `outlive` left for its result to continue, and the generation it left it in.
  let outlived: { id: string; generation: number } | undefined;
  let checkpoint: BridgeState | undefined, checkpointShared = false, interruptedTool: { id: string; error: Error } | undefined, rebasedTool: string | undefined;
  let selection: string | undefined, connection: Connection | undefined, sessionId: string | undefined, imported = false, pointers = false, configuration: string | undefined;
  let history: any[] = [], historyDigest: string | undefined, stream: AssistantMessageEventStream | undefined, streamRevision = 0, output: AssistantMessage | undefined;
  let request: SimpleStreamOptions = {}, model: Model<any>, prompting = false, toolDelivered = false, handingOver = false, holdingTools = false, steerEpoch = 0;
  let stopping: Promise<void> | undefined, opening: { controller: AbortController; done: Promise<void> } | undefined;
  let promptUsage: { used?: number; ordinal: number; steerEpoch: number } | undefined, promptResponse: Promise<any> | undefined;
  let usageReader: ReturnType<typeof createNativeUsageReader> | undefined, contextSampler: ReturnType<typeof setInterval> | undefined;
  let publishedGeneration: number | undefined, publishedOrdinal = 0, reportedUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let generation = 0, queue: Promise<void> = Promise.resolve(), tools: PendingTool[] = [], removeAbort: (() => void) | undefined, openBlock: number | undefined;
  const ended = new WeakSet<AssistantMessageEventStream>(), setHistory = (next: any[]) => { history = next; historyDigest = undefined; }, getHistoryDigest = () => (historyDigest ??= historyKey(history));

  function closeBlock() {
    if (openBlock === undefined || !stream || !output) return;
    const b = output.content[openBlock]!;
    if (b.type === "text" || b.type === "thinking") stream.push({ type: `${b.type}_end`, contentIndex: openBlock, content: b.type === "text" ? b.text : b.thinking, partial: output } as any);
    openBlock = undefined;
  }
  function terminal(reason: "stop" | "toolUse" | "length" | "error" | "aborted", error?: Error) {
    if (!stream || !output) return;
    closeBlock(); const target = stream, message = output;
    ended.add(target); stream = output = undefined;
    if (reason !== "toolUse") { removeAbort?.(); removeAbort = undefined; }
    if (reason !== "error" && reason !== "aborted") {
      history.push(structuredClone(message)); historyDigest = undefined;
      if (reason !== "toolUse") { checkpoint = { sessionId: sessionId!, ...(imported ? { imported: true as const } : {}), ...(pointers ? { pointers: true as const } : {}), configuration: configuration!, historyLength: history.length, historyKey: getHistoryDigest() }; checkpointShared = false; }
    }
    finishStream(target, message, reason, reason === "error" || reason === "aborted" ? (error?.message ?? "Antigravity request aborted") : undefined);
  }
  // An idle agy process stops after a while, once no request is starting or running; its checkpoint stays for the next turn.
  // A request settling while the time runs, such as one a reset left stale, does not restart it.
  const stopIdle = () => { clearTimeout(idle); idle = undefined; };
  function wait() {
    if (idle || stream || prompting || starting.size || !connection) return;
    idle = setTimeout(() => {
      idle = undefined;
      if (stream || prompting || starting.size || !connection) return;
      const saved = checkpoint, shared = checkpointShared;
      reset();
      checkpoint = saved; checkpointShared = shared;
    }, idleMs);
    idle.unref?.();
  }
  function reset(error = new Error("Antigravity session context changed"), rawError = error) {
    stopIdle(); starting.clear(); clearInterval(contextSampler); contextSampler = undefined;
    if (error.message.startsWith(NOT_VERIFIED)) options.onContextFailure?.(`Antigravity turn not verified: ${(error as { reason?: unknown }).reason ?? "unknown"}`);
    else if (error.message === MCP_LIMIT_EXCEEDED) options.onContextFailure?.(error.message);
    const userAborted = !!request.signal?.aborted, cw = model?.contextWindow ?? 0, overflow = !userAborted && toolDelivered && isOverflow(error.message, cw);
    let surfaced = error;
    if (!userAborted && toolDelivered && !overflow && isRecoverable(error.message, cw)) { options.onContextFailure?.(error.message); surfaced = new Error(FAILED_AFTER_TOOL); }
    const pending = !stream && toolDelivered ? tools.find((t) => t.emitted) : undefined, last = history.at(-1);
    if (overflow && (pending || last?.role === "toolResult")) rebasedTool = pending?.id ?? last.toolCallId;
    interruptedTool = pending ? { id: pending.id, error: surfaced } : undefined;
    generation++; terminal(userAborted ? "aborted" : "error", surfaced); removeAbort?.(); removeAbort = undefined;
    for (const t of tools) t.reject(rawError); tools = [];
    const startup = opening; opening = undefined; startup?.controller.abort(new DOMException("Antigravity session context changed", "AbortError"));
    const closing = connection?.close().catch(() => {});
    if (closing || startup) stopping = Promise.all([stopping, closing, connection?.stopped, startup?.done]).then(() => {});
    connection = sessionId = configuration = selection = checkpoint = promptUsage = promptResponse = usageReader = publishedGeneration = undefined;
    imported = pointers = checkpointShared = prompting = toolDelivered = handingOver = holdingTools = false;
    steerEpoch = publishedOrdinal = 0; setHistory([]); reportedUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }; queue = Promise.resolve();
    return stopping;
  }
  // agy gave up on a tool Pi still runs (its 3-minute limit): the native turn ends now, and the tool's result, once Pi has
  // it, continues the turn in a new native session, as after a compaction. With Pi's stream open (its result already sent
  // but not received), the turn ends with the limit's error.
  function outlive(tool: PendingTool) {
    const pending = !stream && toolDelivered && tool.emitted && tools.includes(tool);
    reset(new Error(MCP_LIMIT_EXCEEDED));
    if (pending) { rebasedTool = tool.id; interruptedTool = undefined; outlived = { id: tool.id, generation }; }
  }
  function requireIntactContext(snapshot: NativeUsageSnapshot, phase: ContextDiagnostic["phase"]) {
    if (snapshot.contextIntegrity.status === "intact") return;
    const err = new ContextIntegrityError(snapshot.contextIntegrity);
    options.onContextFailure?.(err.message, { nativeSessionId: sessionId!, generationIndex: snapshot.contextIntegrity.generationIndex, reason: snapshot.contextIntegrity.reason, phase });
    throw err;
  }
  async function failContext(error: unknown) {
    const raw = error instanceof Error ? error : new Error(String(error));
    if (!(error instanceof ContextIntegrityError) || error.integrity.status === "unknown") {
      return void reset(!toolDelivered && isRecoverable(raw.message, model?.contextWindow ?? 0) ? (options.onContextFailure?.(raw.message), notVerified("unconfirmed native error")) : raw, raw);
    }
    const overBudget = error.integrity.status === "over_budget", last = history.at(-1), resumeFrom = toolDelivered && last?.role === "toolResult" ? last.toolCallId : undefined;
    clearInterval(contextSampler); contextSampler = undefined;
    const epoch = ++generation, active = connection!, id = sessionId!, response = promptResponse, pending = tools;
    let confirmed = false;
    try {
      if (!active.initialized.agentCapabilities.sessionCapabilities?.close) throw raw;
      if (response) { active.cancel(id); if ((await response).stopReason !== "cancelled" || epoch !== generation) throw raw; }
      const ack = await active.request("session/close", { sessionId: id });
      if (!ack || typeof ack !== "object" || Array.isArray(ack) || epoch !== generation) throw raw;
      confirmed = true;
    } catch {}
    for (const t of pending) t.reject(raw);
    const closing = Promise.resolve().then(() => active.close());
    if (epoch === generation) { stopping = Promise.all([stopping, closing.catch(() => {}), active.stopped]).then(() => {}); connection = undefined; tools = []; }
    try { await closing; } catch { confirmed = false; }
    if (epoch !== generation) return;
    if (confirmed) { toolDelivered = false; if (resumeFrom) rebasedTool = resumeFrom; }
    reset(confirmed ? raw : new Error(overBudget ? "Antigravity ran out of context and could not close the session cleanly." : "Antigravity context was truncated and the session could not be closed cleanly"));
  }
  function publishUsage(snapshot: NativeUsageSnapshot, source: "native_generation" | "acp_used", acp?: Record<string, unknown>) {
    const raw = snapshot.generations.reduce((s, r) => ({ input: s.input + r.input, output: s.output + r.output, cacheRead: s.cacheRead + r.cacheRead, cacheWrite: s.cacheWrite + r.cacheWrite }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const delta = { ...raw };
    for (const f of ["input", "output", "cacheRead", "cacheWrite"] as const) { delta[f] -= reportedUsage[f]; if (!Number.isSafeInteger(delta[f]) || delta[f] < 0) throw notVerified("native usage decreased"); }
    if (source === "acp_used" && (promptUsage!.ordinal <= publishedOrdinal || (publishedGeneration !== undefined && snapshot.generationIndex <= publishedGeneration))) throw notVerified("stale ACP usage");
    const cur = options.independent ? delta : snapshot.generationIndex === publishedGeneration ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : snapshot;
    Object.assign(output!.usage, { input: cur.input, output: cur.output, cacheRead: cur.cacheRead, cacheWrite: cur.cacheWrite, totalTokens: cur.input + cur.output + cur.cacheRead + cur.cacheWrite, antigravity: { raw: delta, source, ...(acp ? { acp } : {}) } });
    reportedUsage = raw; publishedGeneration = snapshot.generationIndex; publishedOrdinal = promptUsage?.ordinal ?? 0;
  }
  function emitTool() {
    // A queued call agy has given up on meanwhile is dropped: nobody waits for its result.
    for (const e of tools.filter((t) => !t.emitted && t.abandoned?.aborted)) { tools = tools.filter((t) => t !== e); e.reject(new Error("Antigravity gave up on the tool call")); }
    const tool = tools.find((e) => !e.emitted);
    if (!tool || !stream || !output || holdingTools) return;
    const snapshot = usageReader!.readTool(tool.name, tool.args, tool.declaresToolSummary);
    publishUsage(snapshot, "native_generation"); requireIntactContext(snapshot, "tool");
    tool.emitted = true; toolDelivered = true; closeBlock();
    const index = output.content.length, r = tool.args as Record<string, unknown> | null;
    const args = (tool.name === "agent" || tool.name === "program") && r && typeof r === "object" && !Array.isArray(r) && r.action === "wait" && (r.timeout === undefined || (typeof r.timeout === "number" && r.timeout > 150)) ? { ...r, timeout: 150 } : tool.args;
    output.content.push({ type: "toolCall", id: tool.id, name: tool.name, arguments: args });
    stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
    stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(args), partial: output });
    stream.push({ type: "toolcall_end", contentIndex: index, toolCall: output.content[index] as any, partial: output });
    terminal("toolUse");
  }
  function update(params: any, epoch: number) {
    const activePrompt = promptUsage, event = params.update, used = event?.sessionUpdate === "usage_update" && Number.isSafeInteger(event.used) && event.used > 0 ? event.used : undefined;
    if (epoch === generation && params.sessionId === sessionId && activePrompt && used !== undefined) usageReader!.observeContext();
    const turn = steerEpoch, dropped = handingOver ? Promise.resolve().then(() => handingOver) : false;
    queue = queue.then(async () => {
      if ((dropped && await dropped) || epoch !== generation || params.sessionId !== sessionId || turn !== steerEpoch) return;
      const owner = stream; await request.onProviderStreamEvent?.(params, model);
      if (epoch !== generation || params.sessionId !== sessionId || turn !== steerEpoch) return;
      if (event?.sessionUpdate === "usage_update") { if (prompting && activePrompt && activePrompt === promptUsage && used !== undefined) { activePrompt.used = used; activePrompt.ordinal++; } return; }
      if (stream !== owner || !stream || !output) return;
      const type = event?.sessionUpdate === "agent_message_chunk" ? "text" : event?.sessionUpdate === "agent_thought_chunk" ? "thinking" : undefined;
      if (!type || event.content?.type !== "text") return;
      if (openBlock !== undefined && output.content[openBlock]!.type !== type) closeBlock();
      if (openBlock === undefined) { openBlock = output.content.length; output.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" }); stream.push({ type: `${type}_start`, contentIndex: openBlock, partial: output } as any); }
      const block = output.content[openBlock]!, value = event.content.text;
      if (block.type === "text") block.text += value; else if (block.type === "thinking") block.thinking += value;
      stream.push({ type: `${type}_delta`, contentIndex: openBlock, delta: value, partial: output } as any);
    });
    void queue.catch((error) => {
      if (epoch !== generation) return;
      const raw = error instanceof Error ? error : new Error(String(error));
      reset(!request.signal?.aborted && prompting && !toolDelivered && isRecoverable(raw.message, model?.contextWindow ?? 0) ? (options.onContextFailure?.(raw.message), new Error("Antigravity stream hook failed")) : raw, raw);
    });
  }

  async function start(target: AssistantMessageEventStream, selected: Model<any>, context: TranscriptContext, settings: SimpleStreamOptions, resolvedPayload?: unknown) {
    const startedGeneration = generation, startedPrompt = promptUsage, startedRev = streamRevision, followsTool = prompting && toolDelivered;
    settings.signal?.throwIfAborted();
    if (settings.fetch) throw new Error("Antigravity ACP cannot use custom fetch");
    if (settings.maxTokens === 1) throw new Error("Antigravity ACP does not support cache-warming replays");
    const system = getCurrentSystemMessage(context.messages), originalPrompt = system ? getSystemMessageText(system) : "";
    const initial = { systemPrompt: originalPrompt, tools: settings.toolChoice === "none" ? [] : getCurrentTools(context.messages), messages: context.messages.filter((m) => m.role !== "system") };
    const payload = resolvedPayload ?? await settings.onPayload?.(initial, selected) ?? initial;
    // A continuation whose tool agy gave up on while this request was starting goes on from its result (see `outlive`).
    const resumes = outlived !== undefined && outlived.id === rebasedTool && outlived.generation === generation && startedRev === streamRevision
      && context.messages.some((m) => m.role === "toolResult" && m.toolCallId === outlived!.id);
    if (followsTool && !resumes && (startedPrompt !== promptUsage || startedRev !== streamRevision)) {
      if (interruptedTool && context.messages.some((m) => m.role === "toolResult" && m.toolCallId === interruptedTool!.id)) throw interruptedTool.error;
      throw new DOMException("Antigravity tool continuation is no longer current", "AbortError");
    }
    const effective = payload as { systemPrompt: string; tools: any[]; messages: any[] };
    const serverName = mcpServerName(effective.tools);
    const systemPrompt = effective.systemPrompt === originalPrompt && system?.sections ? projectSystemPrompt(system, new Map(effective.tools.map((t) => [`mcp_${serverName}_${t.name}`, t.name]))) : effective.systemPrompt;
    const messages = replayed(effective.messages);
    const interrupted = interruptedTool; interruptedTool = undefined;
    if (interrupted && messages.some((m) => m.role === "toolResult" && m.toolCallId === interrupted.id)) throw interrupted.error;
    if (startedGeneration !== generation && !resumes) throw new Error("Pi session context changed before the request started");

    let boundary = messages.length; while (boundary > 0 && messages[boundary - 1].role === "user") boundary--;
    const tail = messages.at(-1); if (tail?.role !== "toolResult" || tail.toolCallId !== rebasedTool) rebasedTool = undefined;
    const continuing = rebasedTool !== undefined, currentPrompt = continuing ? [{ type: "text", text: "Continue from the tool result above." }] : promptContent(messages.slice(boundary));
    if (estimateAdmission(systemPrompt, effective.tools, messages.slice(0, boundary), currentPrompt, serverName) > selected.contextWindow) throw new Error(PROMPT_TOO_LONG);

    if (!prompting) requireWorkingDirectory(options.cwd());
    const env = { ...process.env, ...settings.env }, requestedRoot = resolve(options.cwd(), env.GEMINI_HOME || join(env.HOME || homedir(), ".gemini"));
    let root: string | undefined; try { root = realpathSync(requestedRoot); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    // Whether an imported result too long for agy is saved for Pi's `read`; a native session pointing to such files is
    // not resumed for a new turn once Pi's tools cannot read them (a pending tool's result still continues it).
    const savesResults = effective.tools.some((t) => t.name === "read") && !!options.localTools?.();
    // Whether such a session gives way to a new import: not when the history cannot be imported (its old pointers stay).
    const givesWay = () => { if (savesResults) return false; try { return !!prepareHistory(messages.slice(0, boundary)); } catch { return false; } };
    const configParts = [AGENT_DEFINITION, HISTORY_IMPORT_POLICY, routing(effective.tools.length > 0, serverName), options.cwd(), systemPrompt, effective.tools, settings.env];
    let config = digest([...configParts, root]); const selectedConfig = digest([selected.id, settings.reasoning]);
    if (stream) throw new Error("Antigravity ACP already has an active stream");
    if (connection && !prompting && (connection.closed || selection !== selectedConfig)) { const s = checkpoint, sh = checkpointShared; reset(); checkpoint = s; checkpointShared = sh; }
    if (checkpointShared) { if (options.claim?.(checkpoint!) === false) reset(); checkpointShared = false; }
    const prefix = !!connection && messages.length >= history.length && historyKey(messages.slice(0, history.length)) === getHistoryDigest();
    const suffix = prefix ? messages.slice(history.length) : messages, pending = tools.find((e) => e.emitted);
    const continuation = pending && suffix[0]?.role === "toolResult" && suffix[0].toolCallId === pending.id && suffix.slice(1).every((m) => m.role === "user");
    if (connection && (configuration !== config || !prefix || (prompting ? !continuation || selection !== selectedConfig : !suffix.length || !suffix.every((m) => m.role === "user") || (pointers && givesWay())))) reset();

    let chunks: string[] | undefined;
    if (currentPrompt.reduce((s, b) => s + (b.type === "text" ? Buffer.byteLength(b.text) : 0), 0) > MAX_PROMPT_TEXT_BYTES) {
      if (currentPrompt.some((b) => b.type !== "text")) throw new Error(PROMPT_TOO_LONG);
      const text = currentPrompt.map((b) => b.text).join("");
      if (!text.isWellFormed()) throw new Error("Antigravity cannot import this history. Compact with another model or start a new conversation.");
      requirePromptInput(currentPrompt); chunks = splitPromptText(text); requirePromptInput([{ type: "text", text: chunks.at(-1)! }]); reset();
    }

    const epoch = generation; model = selected; request = settings; stream = target; streamRevision++; output = outputFor(selected);
    removeAbort?.(); removeAbort = bindAbort(settings.signal, () => reset(new Error("Antigravity request aborted"))); settings.signal?.throwIfAborted();
    const fresh = !connection, owner = options.piSessionId?.();
    let restored = fresh && !chunks && checkpoint?.configuration === config && messages.length > checkpoint.historyLength
      && historyKey(messages.slice(0, checkpoint.historyLength)) === checkpoint.historyKey && messages.slice(checkpoint.historyLength).every((m) => m.role === "user") ? checkpoint : undefined;
    checkpoint = undefined;
    if (restored?.appDataDir !== undefined || (restored?.imported && (!root || !owner || !validSessionId(restored.sessionId))) || (restored?.pointers && givesWay())) restored = undefined;

    const open = async (profile?: { geminiDir: string; historyTarget?: true }, availableTools = effective.tools) => {
      if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError");
      const controller = new AbortController(), unbind = bindAbort(settings.signal, () => controller.abort(settings.signal?.reason));
      if (settings.signal?.aborted) controller.abort(settings.signal.reason);
      let finishOpening!: () => void; const entry = { controller, done: new Promise<void>((r) => { finishOpening = r; }) }; opening = entry;
      try {
        const created = await (options.connect ?? createAcpConnection)(options.cwd(), {
          update: (p) => update(p, epoch),
          tool: async (name, args, abandoned) => {
            // At its limit agy goes on without the result: the turn ends then (see `outlive`), also when Pi's result was
            // not answered yet. Only while the prompt agy made the call in is still running: a later prompt is not this
            // call's to end.
            const calledAt = Date.now(), prompt = promptResponse;
            let entry: PendingTool | undefined;
            abandoned?.addEventListener("abort", () => {
              if (epoch === generation && prompt !== undefined && promptResponse === prompt && Date.now() - calledAt >= MCP_LIMIT_MS) { if (entry?.emitted) outlive(entry); else reset(new Error("Antigravity finished while a Pi tool was pending")); }
            }, { once: true });
            if (!availableTools.length) throw new Error("Antigravity history setup cannot execute tools");
            await queue; if (epoch !== generation) throw new Error("Antigravity session closed");
            if (abandoned?.aborted) throw new Error("Antigravity gave up on the tool call");
            return new Promise((res, rej) => {
              entry = { id: `agy-${randomUUID()}`, name, args, declaresToolSummary: Object.hasOwn(availableTools.find((t) => t.name === name)?.parameters?.properties ?? {}, "toolSummary"), resolve: res, reject: rej, emitted: false, calledAt, abandoned };
              tools.push(entry);
              try { emitTool(); } catch (e) { void failContext(e); }
            });
          },
        }, availableTools, settings.env, controller.signal, profile);
        if (epoch !== generation) { try { await created.close(); } finally { await created.stopped; } throw new DOMException("Antigravity session context changed", "AbortError"); }
        return (connection = created);
      } finally { unbind?.(); if (opening === entry) opening = undefined; finishOpening(); }
    };

    let importedLength = 0, importedSession: string | undefined, importedLosses: ImportLosses | undefined, importedPointers = false;
    if (fresh && !restored && (chunks || messages.some((m) => m.role !== "user"))) {
      if (!chunks) checkedPromptBytes(currentPrompt);
      const projection = [...messages.slice(0, boundary), ...(chunks?.slice(0, -1).map((content) => ({ role: "user" as const, content, timestamp: 0 })) ?? [])];
      const prepared = projection.length && (boundary < messages.length || continuing) ? prepareHistory(projection) : undefined;
      if (!continuing && boundary === messages.length && messages.at(-1)?.role === "toolResult") throw new Error("Antigravity cannot resume from a tool result. Send a new message to continue.");
      if (!prepared) throw new Error("Antigravity cannot import this history. Compact with another model or start a new conversation.");
      if (!chunks) requirePromptInput(currentPrompt);
      if (!owner) throw new Error("Antigravity history import requires a Pi session ID.");
      if (!root) throw new Error("Antigravity history storage is unavailable.");
      const path = join(root, "antigravity-cli"), conversations = join(path, "conversations"), incompatible = new Error("Antigravity history storage layout is unsupported.");
      for (const dir of [path, conversations]) { const s = lstatSync(dir, { throwIfNoEntry: false }); if (s && (!s.isDirectory() || realpathSync(dir) !== dir)) throw incompatible; }
      let existing: string[]; try { existing = readdirSync(conversations).map((n) => n.toLowerCase()); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; existing = []; }
      let created: Connection | undefined;
      try {
        created = await open({ geminiDir: root, historyTarget: true }, []);
        if (!supportsHistory(created.initialized?.agentInfo?.version)) throw new Error("Antigravity history import requires CLI 1.5.15 or later.");
        const session = await created.request("session/new", sessionRequest(options.cwd(), undefined, systemPrompt, created.initialized, false));
        if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError");
        if (!validSessionId(session?.sessionId)) throw new Error("Invalid Antigravity import session ID");
        if (existing.some((n) => n.startsWith(`${session.sessionId.toLowerCase()}.db`))) throw incompatible;
        await created.request("session/close", { sessionId: session.sessionId }); await created.close();
        if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError");
        settings.signal?.throwIfAborted(); connection = undefined;
        const database = join(conversations, `${session.sessionId}.db`); let identity: { dev: number; ino: number };
        try { const s = lstatSync(database); if (realpathSync(database) !== database || !s.isFile()) throw incompatible; identity = { dev: s.dev, ino: s.ino }; }
        catch (e) { if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw incompatible; throw e; }
        const outputs = savesResults ? join(path, "brain", session.sessionId, ".system_generated", "steps") : undefined;
        let saved = false;
        if (!writeHistory(database, session.sessionId, prepared.steps, join(path, "brain", session.sessionId, ".user_uploaded"), identity, serverName, outputs, () => { saved = true; })) throw incompatible;
        importedSession = session.sessionId; importedLength = boundary; importedLosses = prepared.losses; importedPointers = saved;
      } catch (error) {
        if (created) try { await created.close(); } catch {}
        if (epoch !== generation || settings.signal?.aborted) throw new DOMException("Antigravity history import aborted", "AbortError");
        throw error;
      }
    }

    if (!connection) {
      if (restored) { await stopping; if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError"); }
      imported = !!(restored?.imported || importedSession); pointers = importedSession ? importedPointers : !!restored?.pointers;
      const active = await open({ geminiDir: root ?? requestedRoot });
      if (!root) { root = realpathSync(requestedRoot); config = digest([...configParts, root]); }
      const resumeId = restored?.sessionId ?? importedSession;
      if (imported && !supportsHistory(active.initialized?.agentInfo?.version)) { await active.close(); if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError"); throw new Error("Antigravity history import requires CLI 1.5.15 or later."); }
      const params = sessionRequest(options.cwd(), active.mcpServer, systemPrompt, active.initialized, effective.tools.length > 0);
      let session;
      try { session = await active.request(resumeId ? "session/resume" : "session/new", resumeId ? { ...params, sessionId: resumeId } : params); }
      catch (error) {
        if (!restored || Number((error as { code?: unknown }).code) !== -32002) throw error;
        await active.close(); if (epoch !== generation) return;
        connection = stream = output = undefined; return start(target, selected, context, settings, payload);
      }
      if (epoch !== generation) return;
      if (typeof session?.sessionId !== "string" || !session.sessionId || (resumeId && session.sessionId !== resumeId)) throw new Error("Antigravity returned an invalid session ID");
      sessionId = session.sessionId;
      const modelSel = session.configOptions?.find((o: any) => o.category === "model" || o.id === "model");
      const choices = Array.isArray(modelSel?.options) ? modelSel.options.flatMap((o: any) => Array.isArray(o.options) ? o.options : [o]).map((o: any) => o.value) : [];
      const advertised = choices.length ? choices : Array.isArray(session.models?.availableModels) ? session.models.availableModels.map((m: any) => m.modelId) : [];
      if (advertised.length && !advertised.includes(selected.id)) throw new Error(`Antigravity does not support model "${selected.id}"`);
      const selectedModel = modelSel ? await active.request("session/set_config_option", { sessionId, configId: modelSel.id, value: selected.id }) : await active.request("session/set_model", { sessionId, modelId: selected.id });
      if (settings.reasoning) {
        const thinkSel = (selectedModel.configOptions ?? session.configOptions)?.find((o: any) => o.category === "thought_level" || o.id === "thinking_level");
        if (!thinkSel) throw new Error("Antigravity does not advertise a thinking-level selector for this model");
        if (!thinkSel.options?.some((o: any) => o.value === settings.reasoning)) throw new Error(`Antigravity does not support thinking level "${settings.reasoning}"`);
        await active.request("session/set_config_option", { sessionId, configId: thinkSel.id, value: settings.reasoning });
      }
      configuration = config; selection = selectedConfig; usageReader = (options.usageReader ?? createNativeUsageReader)(join(root, "antigravity-cli"), sessionId!, active.mcpServer?.name ?? serverName);
    }
    if (epoch !== generation) return;
    target.push({ type: "start", partial: output! });

    let steer: { release(): void; previous: Promise<any> } | undefined;
    if (prompting) {
      const tool = tools.find((e) => e.emitted)!, result = suffix[0];
      const release = () => { tools = tools.filter((e) => e !== tool); tool.resolve({ content: result.content, isError: result.isError }); };
      setHistory(structuredClone(messages));
      if (suffix.length > 1) steer = { release, previous: promptResponse! };
      else { connection!.setPromptWatchdog(sessionId!, { timeoutMs: settings.timeoutMs }); release(); try { emitTool(); } catch (e) { await failContext(e); } return; }
    }
    const unseen = steer ? suffix.slice(1) : restored ? messages.slice(restored.historyLength) : importedLength ? messages.slice(importedLength) : fresh ? messages : suffix;
    setHistory(structuredClone(messages)); prompting = true;
    if (!steer) { toolDelivered = false; promptUsage = { ordinal: 0, steerEpoch }; publishedGeneration = undefined; publishedOrdinal = 0; reportedUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }; }
    let response: any, sent: Promise<any> | undefined, finishedAt = 0;
    try {
      const prompt = chunks ? [{ type: "text", text: chunks.at(-1)! }] : continuing ? currentPrompt : promptContent(unseen);
      checkedPromptBytes(prompt); requirePromptInput(prompt);
      if (prompt.some((b) => b.type === "image") && connection!.initialized.agentCapabilities.promptCapabilities?.image !== true) throw new Error("Antigravity ACP does not support image prompts");
      if ((!settings.sessionId || settings.sessionId === owner) && importedLosses && Object.values(importedLosses).some((n) => n > 0)) options.onImport?.(importedLosses);
      if (!steer) { const r = usageReader!; r.beginPrompt(); contextSampler = setInterval(() => r.observeContext(), 250).unref(); }
      handingOver = holdingTools = !!steer; if (steer) steerEpoch++;
      sent = promptResponse = connection!.request("session/prompt", { sessionId, prompt }, { timeoutMs: settings.timeoutMs });
      if (steer) {
        const handoff = await Promise.race([steer.previous.then((r) => { if (epoch === generation && r?.stopReason === "end_turn") handingOver = false; return r; }), sent.then(() => undefined)]);
        if (epoch !== generation) return;
        if (handoff?.stopReason !== "end_turn") throw new Error("Antigravity did not hand over the steered turn");
        handingOver = false; await queue; if (epoch !== generation) return;
        steer.release(); holdingTools = false; try { emitTool(); } catch (e) { await failContext(e); return; }
      }
      response = await sent; finishedAt = Date.now(); await queue;
    } catch (error) { if (epoch === generation && (!sent || promptResponse === sent)) reset(rejection(error)); return; }
    if (epoch !== generation || promptResponse !== sent) return;
    clearInterval(contextSampler); contextSampler = undefined; promptResponse = undefined;
    if (response.stopReason === "cancelled" || tools.length || !output) {
      const timedOut = response.stopReason !== "cancelled" ? tools.find((t) => t.emitted && finishedAt - t.calledAt >= MCP_LIMIT_MS) : undefined;
      if (timedOut) return void outlive(timedOut);
      return void reset(new Error(response.stopReason === "cancelled" ? "Antigravity cancelled the request" : "Antigravity finished while a Pi tool was pending"));
    }
    if (response.stopReason === "max_tokens" && toolDelivered) return void reset(new Error("Antigravity stopped after tool delivery: max_tokens"));
    try {
      if (promptUsage?.used === undefined) throw notVerified("no ACP usage update");
      const snapshot = usageReader!.readCompletion(promptUsage.used), u = response.usage;
      const acp = u ? Object.fromEntries(["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"].map((k) => [k, Number.isSafeInteger(u[k]) && u[k] >= 0 ? u[k] : null])) : undefined;
      if (snapshot.trailingEmpty) {
        requireIntactContext(snapshot, "completion");
        if (output.content.length || !toolDelivered || promptUsage.steerEpoch !== steerEpoch || snapshot.generationIndex !== publishedGeneration) throw notVerified("trailing empty generation");
        publishUsage(snapshot, "native_generation", acp);
      } else { publishUsage(snapshot, "acp_used", acp); requireIntactContext(snapshot, "completion"); }
    } catch (error) { return void await failContext(error); }
    prompting = false; promptUsage = undefined;
    if (response.stopReason === "refusal" || response.stopReason === "max_turn_requests") reset(new Error(`Antigravity stopped: ${response.stopReason}`));
    else terminal(response.stopReason === "max_tokens" ? "length" : "stop");
  }

  return {
    reset() { rebasedTool = undefined; return reset(); },
    // A tool interrupted before this reset (agy gave up on it, say) continues from its result too.
    rebase() { const prior = interruptedTool, s = reset(); rebasedTool = (interruptedTool ?? prior)?.id ?? rebasedTool; interruptedTool = undefined; return s; },
    restore(state: BridgeState | undefined) { checkpoint = state; checkpointShared = !!state; },
    settle() {
      interruptedTool = undefined;
      if (prompting && !stream) reset(new Error("Pi stopped while an Antigravity tool was pending"));
      else if (!prompting && checkpoint && !checkpointShared) checkpointShared = options.save?.(checkpoint) === true;
    },
    streamSimple(selected: Model<any>, context: TranscriptContext, settings: SimpleStreamOptions = {}) {
      const target = createAssistantMessageEventStream(), origPrompt = promptUsage, origRev = streamRevision, followsTool = prompting && toolDelivered;
      const token = {}; stopIdle(); starting.add(token);
      void start(target, selected, context, settings).finally(() => { starting.delete(token); wait(); }).catch((error) => {
        if (ended.has(target)) return;
        const raw = error instanceof Error ? error : new Error(String(error)), userAborted = !!settings.signal?.aborted;
        const unsafe = followsTool || (stream === target && prompting && toolDelivered);
        const surfaced = !userAborted && unsafe && isRecoverable(raw.message, selected.contextWindow) && !isOverflow(raw.message, selected.contextWindow) ? (options.onContextFailure?.(raw.message), new Error(FAILED_AFTER_TOOL)) : raw;
        if (stream === target) reset(surfaced, raw);
        else { if (unsafe && origPrompt === promptUsage && origRev === streamRevision) reset(surfaced, raw); ended.add(target); finishStream(target, outputFor(selected), userAborted ? "aborted" : "error", surfaced.message); }
      });
      return target;
    },
  };
}
