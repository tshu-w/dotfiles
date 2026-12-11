import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire, findPackageJSON } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentTools, getSystemMessageText,
  isContextOverflow, isRetryableAssistantError,
  type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AGENT_DEFINITION, createAcpConnection } from "./transport.js";
import { HISTORY_IMPORT_POLICY, MAX_PROMPT_TEXT_BYTES, PROMPT_TOO_LONG, boundedToolResultText, prepareHistory, splitPromptText, writeHistory, type ImportLosses } from "./history.js";
import { createNativeUsageReader, type NativeContextIntegrity, type NativeUsageSnapshot } from "./usage.js";
import { rewriteToolReferences } from "../tool-references.js";
import { withoutPiDefaults } from "../system-prompt.js";

const aiPackage = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(join(getPackageDir(), "package.json")))!;
const estimateExport = JSON.parse(readFileSync(aiPackage, "utf8")).exports["./utils/*"].import.replace("*", "estimate");
const { estimateMessageTokens } = createRequire(aiPackage)(estimateExport);

export const PROVIDER_ID = "antigravity";
const routing = (hasTools: boolean) => hasTools
  ? "Use only the Pi tools exposed through MCP. Short tool names in the following instructions refer to their mcp_pi_<name> counterparts."
  : "No Pi tools are available for this request.";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function estimateAdmissionTokens(message: any): number {
  let nonAscii = 0;
  const ascii = (text: string) => text.replace(/[^\x00-\x7f]/gu, () => { nonAscii++; return ""; });
  let tokens: number;
  if (message.role === "system") {
    tokens = estimateMessageTokens({ ...message, content: ascii(message.content), toolsAdded: undefined });
    if (message.toolsAdded.length) {
      tokens += estimateMessageTokens({ role: "user", content: ascii(JSON.stringify(message.toolsAdded)), timestamp: 0 });
    }
  } else {
    const content = typeof message.content === "string" ? ascii(message.content) : message.content.map((block: any) => {
      if (block.type === "text") return { ...block, text: ascii(block.text) };
      if (block.type === "toolCall") return { type: "text", text: ascii(block.name + JSON.stringify(block.arguments)) };
      return block;
    });
    tokens = estimateMessageTokens({ ...message, content });
  }
  return tokens + nonAscii;
}

function supportsHistory(version: unknown): boolean {
  if (typeof version !== "string") return false;
  const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) return false;
  const parts = match.slice(1, 4).map(Number);
  if (!parts.every(Number.isSafeInteger)) return false;
  const minimum = [1, 5, 15];
  for (let index = 0; index < minimum.length; index++) {
    if (parts[index] !== minimum[index]) return parts[index] > minimum[index];
  }
  return !match[4];
}

function historyKey(messages: any[]): string {
  return digest(messages.map(({ role, content, toolCallId, toolName, isError }) => ({ role, content, toolCallId, toolName, isError })));
}

export function sessionRequest(cwd: string, mcpServer: any, systemPrompt: string, initialized: any, hasTools: boolean) {
  if (initialized?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true) {
    throw new Error("Antigravity ACP requires systemPrompt.append support; upgrade agy (tested with 1.5.6)");
  }
  if (mcpServer && initialized.agentCapabilities.mcpCapabilities?.http !== true) {
    throw new Error("Antigravity ACP does not support HTTP MCP servers");
  }
  return {
    cwd, mcpServers: mcpServer ? [mcpServer] : [],
    _meta: { antigravity: {
      systemPrompt: { append: [routing(hasTools), systemPrompt].filter(Boolean).join("\n\n") },
      enabledTools: [],
    } },
  };
}

function outputFor(model: Model<any>): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason: "pending", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

export function promptContent(messages: any[]): any[] {
  return messages.flatMap((message, index) => {
    if (message.role !== "user") throw new Error("ACP continuation requires user input");
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content.map((block: any) => {
      if (block.type === "text" || block.type === "image") return block;
      throw new Error(`Unsupported Antigravity input: ${block.type}`);
    });
    return index > 0 ? [{ type: "text", text: "\n\n" }, ...blocks] : blocks;
  });
}

function checkedPromptBytes(prompt: any[]): number {
  const bytes = prompt.reduce((sum, block) => sum + Buffer.byteLength(
    block.type === "text" ? block.text : "", "utf8"), 0);
  if (bytes > MAX_PROMPT_TEXT_BYTES) {
    throw new Error(PROMPT_TOO_LONG);
  }
  return bytes;
}

const NOT_VERIFIED = "Antigravity turn not verified";
const CONTEXT_UNAVAILABLE = "Antigravity could not verify the conversation context.";
const CONTEXT_WINDOW_EXCEEDED = "Antigravity context window exceeded.";
const OVER_BUDGET_UNCLOSED = "Antigravity ran out of context and could not close the session cleanly.";
const MCP_LIMIT_EXCEEDED = "Antigravity tool call exceeded the 3-minute MCP limit";
const TRUNCATED_UNCLOSED = "Antigravity context was truncated and the session could not be closed cleanly";
const FAILED_AFTER_TOOL = "Antigravity failed after tool delivery; not retried (see native-errors.log)";
const MAX_WAIT_TIMEOUT_SECONDS = 150;
const MCP_TOOL_LIMIT_MS = 175_000;
const CONTINUE_PROMPT = "Continue from the tool result above.";

type ContextFailure = Exclude<NativeContextIntegrity, { status: "intact" }>;
export type ContextDiagnostic = { nativeSessionId: string; generationIndex: number; reason: ContextFailure["reason"]; phase: "tool" | "completion" };

class ContextIntegrityError extends Error {
  constructor(readonly integrity: ContextFailure) {
    super(integrity.status === "truncated" ? PROMPT_TOO_LONG
      : integrity.status === "over_budget" ? CONTEXT_WINDOW_EXCEEDED : CONTEXT_UNAVAILABLE);
  }
}

function clampWaitTimeout<T>(name: string, args: T): T {
  if ((name !== "agent" && name !== "program") || !args || typeof args !== "object" || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  if (record.action !== "wait" || typeof record.timeout !== "number" || record.timeout <= MAX_WAIT_TIMEOUT_SECONDS) return args;
  return { ...record, timeout: MAX_WAIT_TIMEOUT_SECONDS } as T;
}

function errorProbe(message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: PROVIDER_ID,
    provider: PROVIDER_ID,
    model: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage: message,
    timestamp: 0,
  } as AssistantMessage;
}

function isRecoverableErrorMessage(message: string, contextWindow = 0): boolean {
  const probe = errorProbe(message);
  return isRetryableAssistantError(probe) || isContextOverflow(probe, contextWindow);
}

// An overflow stays one after tool delivery: Pi compacts and continues, and nothing is retried as it was.
const isOverflowMessage = (message: string, contextWindow = 0) => isContextOverflow(errorProbe(message), contextWindow);

// Since the last user input, the agent spoke to the user through message_user, which is its answer.
function spokeToUser(messages: any[]): boolean {
  for (let index = messages.length - 1; index >= 0 && messages[index].role !== "user"; index--) {
    const message = messages[index];
    if (message.role === "toolResult" && message.toolName === "message_user" && !message.isError && typeof message.details?.toUser?.text === "string") return true;
  }
  return false;
}

const DEFAULT_PROFILE = "antigravity-cli";
const validSessionId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

function geminiRoot(cwd: string, overrides?: Record<string, string>) {
  const env = { ...process.env, ...overrides };
  return resolve(cwd, env.GEMINI_HOME || join(env.HOME || homedir(), ".gemini"));
}

export interface BridgeState {
  sessionId: string;
  appDataDir?: string;
  imported?: true;
  configuration: string;
  historyLength: number;
  historyKey: string;
}

type Connection = Awaited<ReturnType<typeof createAcpConnection>>;
type PendingTool = { id: string; name: string; args: any; declaresToolSummary: boolean; resolve(value: any): void; reject(error: Error): void; emitted: boolean; emittedAt?: number };

export function createAntigravityBridge(options: {
  cwd(): string;
  piSessionId?(): string | undefined;
  independent?: boolean;
  onImport?(losses: ImportLosses): void;
  onContextFailure?(message: string, diagnostic?: ContextDiagnostic): void;
  save?(state: BridgeState): boolean | void;
  claim?(state: BridgeState): boolean;
  connect?: typeof createAcpConnection;
  usageReader?: typeof createNativeUsageReader;
}) {
  let checkpoint: BridgeState | undefined;
  let checkpointShared = false;
  let interruptedTool: { id: string; error: Error } | undefined;
  let rebasedTool: string | undefined;
  let selection: string | undefined;
  let connection: Connection | undefined;
  let sessionId: string | undefined;
  let imported = false;
  let configuration: string | undefined;
  let history: any[] = [];
  let stream: AssistantMessageEventStream | undefined;
  let streamRevision = 0;
  let output: AssistantMessage | undefined;
  let request: SimpleStreamOptions = {};
  let model: Model<any>;
  let prompting = false;
  let toolDelivered = false;
  let handingOver = false;
  let holdingTools = false;
  let steerEpoch = 0;
  let stopping: Promise<void> | undefined;
  let opening: { controller: AbortController; done: Promise<void> } | undefined;
  let promptUsage: { used?: number; ordinal: number } | undefined;
  let promptResponse: Promise<any> | undefined;
  let usageReader: ReturnType<typeof createNativeUsageReader> | undefined;
  let contextSampler: ReturnType<typeof setInterval> | undefined;
  let publishedGeneration: number | undefined;
  let publishedOrdinal = 0;
  let reportedUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let generation = 0;
  let queue: Promise<void> = Promise.resolve();
  let tools: PendingTool[] = [];
  let removeAbort: (() => void) | undefined;
  const ended = new WeakSet<AssistantMessageEventStream>();
  let openBlock: number | undefined;

  function closeBlock() {
    if (openBlock === undefined || !stream || !output) return;
    const block = output.content[openBlock];
    if (block.type === "text" || block.type === "thinking") {
      stream.push({ type: `${block.type}_end`, contentIndex: openBlock,
        content: block.type === "text" ? block.text : block.thinking, partial: output } as any);
    }
    openBlock = undefined;
  }

  function terminal(reason: "stop" | "toolUse" | "length" | "error" | "aborted", error?: Error) {
    if (!stream || !output) return;
    closeBlock();
    const target = stream, message = output;
    ended.add(target);
    stream = undefined;
    output = undefined;
    if (reason !== "toolUse") {
      removeAbort?.();
      removeAbort = undefined;
    }
    message.stopReason = reason;
    if (reason === "error" || reason === "aborted") {
      message.errorMessage = error?.message ?? "Antigravity request aborted";
      target.push({ type: "error", reason, error: message });
    } else {
      history.push(structuredClone(message));
      if (reason !== "toolUse") {
        checkpoint = { sessionId: sessionId!, ...(imported ? { imported: true as const } : {}), configuration: configuration!, historyLength: history.length, historyKey: historyKey(history) };
        checkpointShared = false;
      }
      target.push({ type: "done", reason, message });
    }
    target.end();
  }

  function reset(error = new Error("Antigravity session context changed"), rawError = error) {
    clearInterval(contextSampler);
    contextSampler = undefined;
    if (error.message.startsWith(NOT_VERIFIED) || error.message === MCP_LIMIT_EXCEEDED) {
      options.onContextFailure?.(error.message);
    }
    const userAborted = !!request.signal?.aborted;
    let surfaced = error;
    const overflow = !userAborted && toolDelivered && isOverflowMessage(error.message, model?.contextWindow ?? 0);
    if (!userAborted && toolDelivered && !overflow && isRecoverableErrorMessage(error.message, model?.contextWindow ?? 0)) {
      options.onContextFailure?.(error.message);
      surfaced = new Error(FAILED_AFTER_TOOL);
    }
    const pending = !stream && toolDelivered ? tools.find((tool) => tool.emitted) : undefined;
    // After Pi compacts, the request that ends at the last tool result continues from it.
    const last = history.at(-1);
    if (overflow && (pending || last?.role === "toolResult")) rebasedTool = pending?.id ?? last.toolCallId;
    interruptedTool = pending ? { id: pending.id, error: surfaced } : undefined;
    generation++;
    terminal(userAborted ? "aborted" : "error", surfaced);
    removeAbort?.();
    removeAbort = undefined;
    for (const tool of tools) tool.reject(rawError);
    tools = [];
    const startup = opening;
    opening = undefined;
    startup?.controller.abort(new DOMException("Antigravity session context changed", "AbortError"));
    const closing = connection?.close().catch(() => {});
    if (closing || startup) stopping = Promise.all([stopping, closing, connection?.stopped, startup?.done]).then(() => {});
    connection = undefined;
    sessionId = undefined;
    imported = false;
    configuration = undefined;
    selection = undefined;
    checkpoint = undefined;
    checkpointShared = false;
    history = [];
    prompting = false;
    toolDelivered = false;
    handingOver = false;
    holdingTools = false;
    steerEpoch = 0;
    promptUsage = undefined;
    promptResponse = undefined;
    usageReader = undefined;
    publishedGeneration = undefined;
    publishedOrdinal = 0;
    reportedUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    queue = Promise.resolve();
    return stopping;
  }

  function requireIntactContext(snapshot: NativeUsageSnapshot, phase: ContextDiagnostic["phase"]) {
    const integrity = snapshot.contextIntegrity;
    if (integrity.status === "intact") return;
    const error = new ContextIntegrityError(integrity);
    options.onContextFailure?.(error.message, { nativeSessionId: sessionId!, generationIndex: integrity.generationIndex, reason: integrity.reason, phase });
    throw error;
  }

  async function failContext(error: unknown) {
    const raw = error instanceof Error ? error : new Error(String(error));
    if (!(error instanceof ContextIntegrityError) || error.integrity.status === "unknown") {
      const surfaced = !toolDelivered && isRecoverableErrorMessage(raw.message, model?.contextWindow ?? 0)
        ? (options.onContextFailure?.(raw.message), new Error(`${NOT_VERIFIED}: unconfirmed native error`))
        : raw;
      reset(surfaced, raw);
      return;
    }
    const overBudget = error.integrity.status === "over_budget";
    // Tools that reached Pi have their results in its history: once the session is closed, Pi compacts and continues
    // from the last of them, which rebuilds the native session from the compacted history.
    const last = history.at(-1);
    const resumeFrom = toolDelivered && last?.role === "toolResult" ? last.toolCallId : undefined;
    clearInterval(contextSampler);
    contextSampler = undefined;
    const epoch = ++generation, active = connection!, id = sessionId!, response = promptResponse, pending = tools;
    let confirmed = false;
    try {
      if (!active.initialized.agentCapabilities.sessionCapabilities?.close) throw raw;
      if (response) {
        active.cancel(id);
        if ((await response).stopReason !== "cancelled" || epoch !== generation) throw raw;
      }
      const acknowledgement = await active.request("session/close", { sessionId: id });
      if (!acknowledgement || typeof acknowledgement !== "object" || Array.isArray(acknowledgement)) throw raw;
      if (epoch !== generation) throw raw;
      confirmed = true;
    } catch {}
    for (const tool of pending) tool.reject(raw);
    const closing = Promise.resolve().then(() => active.close());
    if (epoch === generation) {
      stopping = Promise.all([stopping, closing.catch(() => {}), active.stopped]).then(() => {});
      connection = undefined;
      tools = [];
    }
    try { await closing; } catch { confirmed = false; }
    if (epoch !== generation) return;
    if (confirmed) {
      toolDelivered = false;
      if (resumeFrom) rebasedTool = resumeFrom;
    }
    reset(confirmed ? raw : new Error(overBudget ? OVER_BUDGET_UNCLOSED : TRUNCATED_UNCLOSED));
  }

  function publishUsage(snapshot: NativeUsageSnapshot, raw: typeof reportedUsage, source: "native_generation" | "acp_used", acp?: Record<string, unknown>) {
    const delta = { ...raw };
    for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      delta[field] -= reportedUsage[field];
      if (!Number.isSafeInteger(delta[field]) || delta[field] < 0) throw new Error(`${NOT_VERIFIED}: native usage decreased`);
    }
    if (source === "acp_used" && (promptUsage!.ordinal <= publishedOrdinal
      || (publishedGeneration !== undefined && snapshot.generationIndex <= publishedGeneration))) {
      throw new Error(`${NOT_VERIFIED}: stale ACP usage`);
    }
    const current = options.independent ? delta : snapshot.generationIndex === publishedGeneration
      ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : snapshot;
    Object.assign(output!.usage, {
      input: current.input, output: current.output, cacheRead: current.cacheRead, cacheWrite: current.cacheWrite,
      totalTokens: current.input + current.output + current.cacheRead + current.cacheWrite,
      antigravity: { raw: delta, source, ...(acp ? { acp } : {}) },
    });
    reportedUsage = raw;
    publishedGeneration = snapshot.generationIndex;
    publishedOrdinal = promptUsage?.ordinal ?? 0;
  }

  function emitTool() {
    const tool = tools.find((entry) => !entry.emitted);
    if (!tool || !stream || !output || holdingTools) return;
    const snapshot = usageReader!.readTool(tool.name, tool.args, tool.declaresToolSummary);
    const raw = snapshot.generations.reduce((sum, row) => ({
      input: sum.input + row.input, output: sum.output + row.output,
      cacheRead: sum.cacheRead + row.cacheRead, cacheWrite: sum.cacheWrite + row.cacheWrite,
    }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    publishUsage(snapshot, raw, "native_generation");
    requireIntactContext(snapshot, "tool");
    tool.emitted = true;
    tool.emittedAt = Date.now();
    toolDelivered = true;
    closeBlock();
    const index = output.content.length;
    const args = clampWaitTimeout(tool.name, tool.args);
    output.content.push({ type: "toolCall", id: tool.id, name: tool.name, arguments: args });
    stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
    stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(args), partial: output });
    stream.push({ type: "toolcall_end", contentIndex: index, toolCall: output.content[index] as any, partial: output });
    terminal("toolUse");
  }

  function update(params: any, epoch: number) {
    const activePrompt = promptUsage;
    const event = params.update;
    const used = event?.sessionUpdate === "usage_update" && Number.isSafeInteger(event.used) && event.used > 0 ? event.used : undefined;
    if (epoch === generation && params.sessionId === sessionId && activePrompt && used !== undefined) {
      usageReader!.observeContext();
    }
    const turn = steerEpoch;
    const dropped = handingOver ? Promise.resolve().then(() => handingOver) : false;
    queue = queue.then(async () => {
      if (dropped && await dropped) return;
      if (epoch !== generation || params.sessionId !== sessionId || turn !== steerEpoch) return;
      const owner = stream;
      await request.onProviderStreamEvent?.(params, model);
      if (epoch !== generation || params.sessionId !== sessionId || turn !== steerEpoch) return;
      if (event?.sessionUpdate === "usage_update") {
        if (prompting && activePrompt && activePrompt === promptUsage && used !== undefined) {
          activePrompt.used = used;
          activePrompt.ordinal++;
        }
        return;
      }
      if (stream !== owner || !stream || !output) return;
      const type = event?.sessionUpdate === "agent_message_chunk" ? "text"
        : event?.sessionUpdate === "agent_thought_chunk" ? "thinking" : undefined;
      if (!type || event.content?.type !== "text") return;
      if (openBlock !== undefined && output.content[openBlock].type !== type) closeBlock();
      if (openBlock === undefined) {
        openBlock = output.content.length;
        output.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" });
        stream.push({ type: `${type}_start`, contentIndex: openBlock, partial: output } as any);
      }
      const block = output.content[openBlock];
      const value = event.content.text;
      if (block.type === "text") block.text += value;
      else if (block.type === "thinking") block.thinking += value;
      stream.push({ type: `${type}_delta`, contentIndex: openBlock, delta: value, partial: output } as any);
    });
    void queue.catch((error) => {
      if (epoch !== generation) return;
      const raw = error instanceof Error ? error : new Error(String(error));
      const surfaced = !request.signal?.aborted && prompting && !toolDelivered && isRecoverableErrorMessage(raw.message, model?.contextWindow ?? 0)
        ? (options.onContextFailure?.(raw.message), new Error("Antigravity stream hook failed"))
        : raw;
      reset(surfaced, raw);
    });
  }

  async function start(target: AssistantMessageEventStream, selected: Model<any>, context: TranscriptContext, settings: SimpleStreamOptions, resolvedPayload?: unknown) {
    const startedGeneration = generation;
    const startedPrompt = promptUsage, startedStreamRevision = streamRevision;
    const followsTool = prompting && toolDelivered;
    settings.signal?.throwIfAborted();
    if (settings.fetch) throw new Error("Antigravity ACP cannot use custom fetch");
    if (settings.maxTokens === 1) throw new Error("Antigravity ACP does not support cache-warming replays");
    const system = getCurrentSystemMessage(context.messages);
    const originalPrompt = system ? getSystemMessageText(system) : "";
    const initial = {
      systemPrompt: originalPrompt,
      tools: settings.toolChoice === "none" ? [] : getCurrentTools(context.messages),
      messages: context.messages.filter((message) => message.role !== "system"),
    };
    const payload = resolvedPayload ?? await settings.onPayload?.(initial, selected) ?? initial;
    if (followsTool && (startedPrompt !== promptUsage || startedStreamRevision !== streamRevision)) {
      if (interruptedTool && context.messages.some(message => message.role === "toolResult" && message.toolCallId === interruptedTool!.id)) {
        throw interruptedTool.error;
      }
      throw new DOMException("Antigravity tool continuation is no longer current", "AbortError");
    }
    const effective = payload as { systemPrompt: string; tools: any[]; messages: any[] };
    let systemPrompt = effective.systemPrompt;
    if (systemPrompt === originalPrompt && system?.sections) {
      const sections = withoutPiDefaults(system.sections);
      const names = new Map<string, string>(effective.tools.map((tool) => [`mcp_pi_${tool.name}`, tool.name]));
      for (const name of ["tools", "rules", "skills"]) {
        if (sections[name]) sections[name] = rewriteToolReferences(sections[name], names);
      }
      systemPrompt = getSystemMessageText({ ...system, sections });
    }
    const messages = effective.messages.filter((message) => message.role !== "assistant" || !["error", "aborted"].includes(message.stopReason));
    const interrupted = interruptedTool;
    interruptedTool = undefined;
    if (interrupted && messages.some((message) => message.role === "toolResult" && message.toolCallId === interrupted.id)) throw interrupted.error;
    if (startedGeneration !== generation) throw new Error("Pi session context changed before the request started");
    let boundary = messages.length;
    while (boundary > 0 && messages[boundary - 1].role === "user") boundary--;
    // A compaction inside a tool round rebuilds the native session and continues from its tool result.
    // Retries of the same context keep the rebased continuation until the transcript moves past its tool result.
    const tail = messages.at(-1);
    if (tail?.role !== "toolResult" || tail.toolCallId !== rebasedTool) rebasedTool = undefined;
    const continuing = rebasedTool !== undefined;
    const currentPrompt = continuing ? [{ type: "text", text: CONTINUE_PROMPT }] : promptContent(messages.slice(boundary));
    const projected = [...messages.slice(0, boundary), ...(currentPrompt.length ? [{ role: "user", content: currentPrompt, timestamp: 0 }] : [])].flatMap(message => {
      if (message.role === "user") {
        const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
        if (content.every((block: any) => block.type === "text")) {
          return splitPromptText(content.map((block: any) => block.text).join("")).map(text => ({ ...message, content: text }));
        }
      }
      if (message.role === "toolResult") {
        const text = boundedToolResultText(message.content.map((block: any) => block.type === "text" ? block.text : "[Pi omitted an image]").join("\n"), message.isError);
        return [{ ...message, content: [{ type: "text", text: (message.isError ? "Encountered error in tool execution: " : "") + text }] }];
      }
      if (message.role === "assistant") return [{ ...message, content: message.content.filter((block: any) => block.type !== "thinking")
        .map((block: any) => block.type === "toolCall" ? { ...block, name: `mcp_pi_${block.name}` } : block) }];
      return [message];
    });
    const estimated = estimateAdmissionTokens({ role: "system", timestamp: 0,
      content: [routing(effective.tools.length > 0), systemPrompt].filter(Boolean).join("\n\n"),
      toolsAdded: effective.tools.map(tool => ({ name: `mcp_pi_${tool.name}`, description: tool.description, parameters: tool.parameters })),
    }) + projected.reduce((sum, message) => sum + estimateAdmissionTokens(message), 0);
    if (estimated > selected.contextWindow) throw new Error(PROMPT_TOO_LONG);
    const requestedRoot = geminiRoot(options.cwd(), settings.env);
    let root: string | undefined;
    try { root = realpathSync(requestedRoot); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const configParts = [AGENT_DEFINITION, HISTORY_IMPORT_POLICY, routing(effective.tools.length > 0), options.cwd(), systemPrompt, effective.tools, settings.env];
    let config = digest([...configParts, root]);
    const selectedConfig = digest([selected.id, settings.reasoning]);
    if (stream) throw new Error("Antigravity ACP already has an active stream");
    if (connection && !prompting && (connection.closed || selection !== selectedConfig)) {
      const saved = checkpoint, shared = checkpointShared;
      reset();
      checkpoint = saved;
      checkpointShared = shared;
    }
    if (checkpointShared) {
      if (options.claim?.(checkpoint!) === false) reset();
      checkpointShared = false;
    }
    const prefix = historyKey(messages.slice(0, history.length)) === historyKey(history) && messages.length >= history.length;
    const suffix = prefix ? messages.slice(history.length) : messages;
    const pending = tools.find((entry) => entry.emitted);
    const continuation = pending && suffix[0]?.role === "toolResult" && suffix[0].toolCallId === pending.id
      && suffix.slice(1).every((message) => message.role === "user");
    if (connection && (configuration !== config || !prefix || (prompting ? !continuation || selection !== selectedConfig : !suffix.length || !suffix.every((message) => message.role === "user")))) reset();
    const currentBytes = currentPrompt.reduce((sum, block) => sum + (block.type === "text" ? Buffer.byteLength(block.text) : 0), 0);
    let chunks: string[] | undefined;
    if (currentBytes > MAX_PROMPT_TEXT_BYTES) {
      if (currentPrompt.some(block => block.type !== "text")) throw new Error(PROMPT_TOO_LONG);
      const text = currentPrompt.map(block => block.text).join("");
      if (!text.isWellFormed()) throw new Error("Antigravity cannot import this history. Compact with another model or start a new conversation.");
      chunks = splitPromptText(text);
      reset();
    }
    const epoch = generation;
    model = selected;
    request = settings;
    stream = target;
    streamRevision++;
    output = outputFor(selected);
    const abort = () => reset(new Error("Antigravity request aborted"));
    removeAbort?.();
    settings.signal?.addEventListener("abort", abort, { once: true });
    removeAbort = () => settings.signal?.removeEventListener("abort", abort);
    settings.signal?.throwIfAborted();
    const fresh = !connection;
    let restored = fresh && !chunks && checkpoint?.configuration === config
      && messages.length > checkpoint.historyLength
      && historyKey(messages.slice(0, checkpoint.historyLength)) === checkpoint.historyKey
      && messages.slice(checkpoint.historyLength).every((message) => message.role === "user") ? checkpoint : undefined;
    checkpoint = undefined;
    const owner = options.piSessionId?.();
    if (restored?.appDataDir !== undefined
      || (restored?.imported && (!root || !owner || !validSessionId(restored.sessionId)))) restored = undefined;
    const open = async (profile?: { geminiDir: string; historyTarget?: true }, availableTools = effective.tools) => {
      if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError");
      const controller = new AbortController();
      const abort = () => controller.abort(settings.signal?.reason);
      if (settings.signal?.aborted) abort();
      else settings.signal?.addEventListener("abort", abort, { once: true });
      let finishOpening!: () => void;
      const entry = { controller, done: new Promise<void>((resolve) => { finishOpening = resolve; }) };
      opening = entry;
      try {
        const created = await (options.connect ?? createAcpConnection)(options.cwd(), {
          update: (params) => update(params, epoch),
          tool: async (name, args) => {
            if (!availableTools.length) throw new Error("Antigravity history setup cannot execute tools");
            await queue;
            if (epoch !== generation) throw new Error("Antigravity session closed");
            return new Promise((resolve, reject) => {
              tools.push({ id: `agy-${randomUUID()}`, name, args,
                declaresToolSummary: Object.hasOwn(availableTools.find(tool => tool.name === name)?.parameters?.properties ?? {}, "toolSummary"),
                resolve, reject, emitted: false });
              try { emitTool(); }
              catch (error) { void failContext(error); }
            });
          },
        }, availableTools, settings.env, controller.signal, profile);
        if (epoch !== generation) {
          try { await created.close(); } finally { await created.stopped; }
          throw new DOMException("Antigravity session context changed", "AbortError");
        }
        connection = created;
        return created;
      } finally {
        settings.signal?.removeEventListener("abort", abort);
        if (opening === entry) opening = undefined;
        finishOpening();
      }
    };
    let importedLength = 0;
    let importedSession: string | undefined;
    let importedLosses: ImportLosses | undefined;
    if (fresh && !restored && (chunks || messages.some(message => message.role !== "user"))) {
      if (!chunks) checkedPromptBytes(currentPrompt);
      const projection = [...messages.slice(0, boundary), ...(chunks?.slice(0, -1).map(content => ({ role: "user" as const, content, timestamp: 0 })) ?? [])];
      const prepared = projection.length > 0 && (boundary < messages.length || continuing)
        ? prepareHistory(projection) : undefined;
      if (!continuing && boundary === messages.length && messages.at(-1)?.role === "toolResult") {
        throw new Error("Antigravity cannot resume from a tool result. Send a new message to continue.");
      }
      if (!prepared) throw new Error("Antigravity cannot import this history. Compact with another model or start a new conversation.");
      if (!owner) throw new Error("Antigravity history import requires a Pi session ID.");
      if (!root) throw new Error("Antigravity history storage is unavailable.");
      const path = join(root, DEFAULT_PROFILE), conversations = join(path, "conversations");
      let created: Connection | undefined;
      const incompatible = new Error("Antigravity history storage layout is unsupported.");
      for (const directory of [path, conversations]) {
        const stat = lstatSync(directory, { throwIfNoEntry: false });
        if (stat && (!stat.isDirectory() || realpathSync(directory) !== directory)) throw incompatible;
      }
      let existing: string[];
      try { existing = readdirSync(conversations).map(name => name.toLowerCase()); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; existing = []; }
      try {
        created = await open({ geminiDir: root, historyTarget: true }, []);
        if (!supportsHistory(created.initialized?.agentInfo?.version)) throw new Error("Antigravity history import requires CLI 1.5.15 or later.");
        const params = sessionRequest(options.cwd(), undefined, systemPrompt, created.initialized, false);
        const session = await created.request("session/new", params);
        if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError");
        if (!validSessionId(session?.sessionId)) throw new Error("Invalid Antigravity import session ID");
        if (existing.some(name => name.startsWith(session.sessionId.toLowerCase() + ".db"))) throw incompatible;
        await created.request("session/close", { sessionId: session.sessionId });
        await created.close();
        if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError");
        settings.signal?.throwIfAborted();
        connection = undefined;
        const database = join(path, "conversations", session.sessionId + ".db");
        let identity: { dev: number; ino: number };
        try {
          const stat = lstatSync(database);
          if (realpathSync(database) !== database || !stat.isFile()) throw incompatible;
          identity = { dev: stat.dev, ino: stat.ino };
        }
        catch (error) {
          if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw incompatible;
          throw error;
        }
        if (!writeHistory(database, session.sessionId, prepared.steps, join(path, "brain", session.sessionId, ".user_uploaded"), identity)) {
          throw incompatible;
        }
        importedSession = session.sessionId;
        importedLength = boundary;
        importedLosses = prepared.losses;
      } catch (error) {
        if (created) {
          try { await created.close(); } catch {}
        }
        if (epoch !== generation || settings.signal?.aborted) throw new DOMException("Antigravity history import aborted", "AbortError");
        throw error;
      }
    }
    if (!connection) {
      if (restored) {
        // A previous agy process may still own the native session being resumed.
        await stopping;
        if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError");
      }
      imported = !!(restored?.imported || importedSession);
      const active = await open({ geminiDir: root ?? requestedRoot });
      if (!root) {
        root = realpathSync(requestedRoot);
        config = digest([...configParts, root]);
      }
      const resumeId = restored?.sessionId ?? importedSession;
      if (imported && !supportsHistory(active.initialized?.agentInfo?.version)) {
        await active.close();
        if (epoch !== generation) throw new DOMException("Antigravity session context changed", "AbortError");
        throw new Error("Antigravity history import requires CLI 1.5.15 or later.");
      }
      const params = sessionRequest(options.cwd(), active.mcpServer, systemPrompt, active.initialized, effective.tools.length > 0);
      let session;
      try {
        session = await active.request(resumeId ? "session/resume" : "session/new",
          resumeId ? { ...params, sessionId: resumeId } : params);
      } catch (error) {
        // -32002: the saved native session no longer exists; rebuild it from Pi's history.
        if (!restored || Number((error as { code?: unknown }).code) !== -32002) throw error;
        await active.close();
        if (epoch !== generation) return;
        connection = undefined;
        stream = undefined;
        output = undefined;
        return start(target, selected, context, settings, payload);
      }
      if (epoch !== generation) return;
      if (typeof session?.sessionId !== "string" || !session.sessionId || (resumeId && session.sessionId !== resumeId)) throw new Error("Antigravity returned an invalid session ID");
      sessionId = session.sessionId;
      const selector = session.configOptions?.find((option: any) => option.category === "model" || option.id === "model");
      const selectedModel = selector
        ? await active.request("session/set_config_option", { sessionId, configId: selector.id, value: selected.id })
        : await active.request("session/set_model", { sessionId, modelId: selected.id });
      if (settings.reasoning) {
        const selector = (selectedModel.configOptions ?? session.configOptions)?.find((option: any) => option.category === "thought_level" || option.id === "thinking_level");
        if (!selector) throw new Error("Antigravity does not advertise a thinking-level selector for this model");
        if (!selector.options?.some((option: any) => option.value === settings.reasoning)) {
          throw new Error(`Antigravity does not support thinking level "${settings.reasoning}"`);
        }
        await active.request("session/set_config_option", { sessionId, configId: selector.id, value: settings.reasoning });
      }
      configuration = config;
      selection = selectedConfig;
      usageReader = (options.usageReader ?? createNativeUsageReader)(join(root, DEFAULT_PROFILE), sessionId!);
    }
    if (epoch !== generation) return;
    target.push({ type: "start", partial: output! });
    let steer: { release(): void; previous: Promise<any> } | undefined;
    if (prompting) {
      const tool = tools.find((entry) => entry.emitted)!;
      const result = suffix[0];
      const release = () => {
        tools = tools.filter((entry) => entry !== tool);
        tool.resolve({ content: result.content, isError: result.isError });
      };
      history = structuredClone(messages);
      if (suffix.length > 1) steer = { release, previous: promptResponse! };
      else {
        connection!.setPromptWatchdog(sessionId!, { timeoutMs: settings.timeoutMs });
        release();
        try { emitTool(); }
        catch (error) { await failContext(error); }
        return;
      }
    }
    const unseen = steer ? suffix.slice(1) : restored ? messages.slice(restored.historyLength) : importedLength ? messages.slice(importedLength) : fresh ? messages : suffix;
    history = structuredClone(messages);
    prompting = true;
    if (!steer) {
      toolDelivered = false;
      promptUsage = { ordinal: 0 };
      publishedGeneration = undefined;
      publishedOrdinal = 0;
      reportedUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    }
    let response: any, sent: Promise<any> | undefined;
    try {
      const prompt = chunks ? [{ type: "text", text: chunks.at(-1)! }] : continuing ? currentPrompt : promptContent(unseen);
      checkedPromptBytes(prompt);
      const capabilities = connection!.initialized.agentCapabilities.promptCapabilities;
      if (prompt.some((block) => block.type === "image") && capabilities?.image !== true) {
        throw new Error("Antigravity ACP does not support image prompts");
      }
      if ((!settings.sessionId || settings.sessionId === owner)
        && importedLosses && Object.values(importedLosses).some(count => count > 0)) options.onImport?.(importedLosses);
      if (!steer) {
        const reader = usageReader!;
        reader.beginPrompt();
        // agy can finish an internal retry without an ACP usage update and
        // prune its breakdown when the next generation is written.
        contextSampler = setInterval(() => reader.observeContext(), 250).unref();
      }
      handingOver = !!steer;
      holdingTools = !!steer;
      if (steer) steerEpoch++;
      sent = promptResponse = connection!.request("session/prompt", { sessionId, prompt }, { timeoutMs: settings.timeoutMs });
      if (steer) {
        // end_turn hands off the RPC, not the generation: the old tool batch can still be running.
        // Keep the native baseline until the turn completes; generation IDs deduplicate its usage.
        const handedOff = steer.previous.then((result) => {
          if (epoch === generation && result?.stopReason === "end_turn") handingOver = false;
          return result;
        });
        const handoff = await Promise.race([handedOff, sent.then(() => undefined)]);
        if (epoch !== generation) return;
        if (handoff?.stopReason !== "end_turn") throw new Error("Antigravity did not hand over the steered turn");
        handingOver = false;
        await queue;
        if (epoch !== generation) return;
        steer.release();
        holdingTools = false;
        try { emitTool(); }
        catch (error) { await failContext(error); return; }
      }
      response = await sent;
      await queue;
    } catch (error) {
      if (epoch === generation && (!sent || promptResponse === sent)) reset(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (epoch !== generation || promptResponse !== sent) return;
    clearInterval(contextSampler);
    contextSampler = undefined;
    promptResponse = undefined;
    if (response.stopReason === "cancelled" || tools.length || !output) {
      const timedOutTool = response.stopReason !== "cancelled"
        && tools.some((tool) => tool.emitted && tool.emittedAt !== undefined && Date.now() - tool.emittedAt >= MCP_TOOL_LIMIT_MS);
      reset(new Error(response.stopReason === "cancelled"
        ? "Antigravity cancelled the request"
        : timedOutTool ? MCP_LIMIT_EXCEEDED : "Antigravity finished while a Pi tool was pending"));
      return;
    }
    if (response.stopReason === "max_tokens" && toolDelivered) {
      reset(new Error("Antigravity stopped after tool delivery: max_tokens"));
      return;
    }
    try {
      if (promptUsage?.used === undefined) throw new Error(`${NOT_VERIFIED}: no ACP usage update`);
      const snapshot = usageReader!.readCompletion(promptUsage.used);
      const usage = response.usage;
      const raw = snapshot.generations.reduce((sum, row) => ({
        input: sum.input + row.input, output: sum.output + row.output,
        cacheRead: sum.cacheRead + row.cacheRead, cacheWrite: sum.cacheWrite + row.cacheWrite,
      }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      const acp = usage ? Object.fromEntries(
        ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"].map(key =>
          [key, Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] : null]),
      ) : undefined;
      publishUsage(snapshot, raw, "acp_used", acp);
      requireIntactContext(snapshot, "completion");
    } catch (error) {
      await failContext(error);
      return;
    }
    prompting = false;
    promptUsage = undefined;
    if (["refusal", "max_turn_requests"].includes(response.stopReason)) reset(new Error(`Antigravity stopped: ${response.stopReason}`));
    else if (!output.content.some((block) => block.type === "text" && block.text.trim()) && !spokeToUser(history)) {
      reset(new Error("Antigravity finished without a text response; check tool permissions and ACP events"));
    } else {
      terminal(response.stopReason === "max_tokens" ? "length" : "stop");
    }
  }

  return {
    reset() {
      rebasedTool = undefined;
      return reset();
    },
    rebase() {
      const stopping = reset();
      rebasedTool = interruptedTool?.id ?? rebasedTool;
      interruptedTool = undefined;
      return stopping;
    },
    restore(state: BridgeState | undefined) { checkpoint = state; checkpointShared = !!state; },
    settle() {
      interruptedTool = undefined;
      if (prompting && !stream) reset(new Error("Pi stopped while an Antigravity tool was pending"));
      else if (!prompting && checkpoint && !checkpointShared) checkpointShared = options.save?.(checkpoint) === true;
    },
    streamSimple(selected: Model<any>, context: TranscriptContext, settings: SimpleStreamOptions = {}) {
      const target = createAssistantMessageEventStream();
      const originalPrompt = promptUsage, originalStreamRevision = streamRevision;
      const followsTool = prompting && toolDelivered;
      void start(target, selected, context, settings).catch((error) => {
        if (ended.has(target)) return;
        const raw = error instanceof Error ? error : new Error(String(error));
        const userAborted = !!settings.signal?.aborted;
        const unsafe = followsTool || (stream === target && prompting && toolDelivered);
        const surfaced = !userAborted && unsafe && isRecoverableErrorMessage(raw.message, selected.contextWindow)
          && !isOverflowMessage(raw.message, selected.contextWindow)
          ? (options.onContextFailure?.(raw.message), new Error(FAILED_AFTER_TOOL))
          : raw;
        if (stream === target) reset(surfaced, raw);
        else {
          if (unsafe && originalPrompt === promptUsage && originalStreamRevision === streamRevision) reset(surfaced, raw);
          const message = outputFor(selected);
          message.stopReason = userAborted ? "aborted" : "error";
          message.errorMessage = surfaced.message;
          ended.add(target);
          target.push({ type: "error", reason: message.stopReason, error: message });
          target.end();
        }
      });
      return target;
    },
  };
}
