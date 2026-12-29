// Every message shape Pi's history can hold (pi-ai 1.12's `Message`), through this bridge's import: each case either
// imports or is refused, and the reason is written here. The records below name every role, block type, stop reason and
// field of those types; `npm run check` fails on one Pi adds until it is placed in them.

import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, ImageContent, Message, StopReason, SystemMessage, TextContent, ThinkingContent, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { prepareHistory, replayed } from "../core/history.ts";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (content: UserMessage["content"]): UserMessage => ({ role: "user", content, timestamp: 0 });
const reply = (content: AssistantMessage["content"], stopReason: StopReason, extra: Partial<AssistantMessage> = {}): AssistantMessage =>
  ({ role: "assistant", content, stopReason, api: "anthropic-messages", provider: "anthropic", model: "m", usage, timestamp: 0, ...extra });
const text = (t: string): TextContent => ({ type: "text", text: t });
const call = (id: string, extra: Partial<ToolCall> = {}): ToolCall => ({ type: "toolCall", id, name: "echo", arguments: { text: id }, ...extra });
const result = (id: string, content: ToolResultMessage["content"] = [text(`done ${id}`)], extra: Partial<ToolResultMessage> = {}): ToolResultMessage =>
  ({ role: "toolResult", toolCallId: id, toolName: "echo", content, isError: false, timestamp: 0, ...extra });
const png: ImageContent = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" };
const thinking = (extra: Partial<ThinkingContent> = {}): ThinkingContent => ({ type: "thinking", thinking: "hidden", ...extra });

type Outcome = "imports" | { refused: string };
// Each case is a history after a first user message; the import sees what the bridge passes it: no system messages
// (the system prompt carries them) and no failed or deferred replies (`replayed`).
const CASES = {
  "user text": { history: [user("plain")], outcome: "imports" },
  "user empty text": { history: [user(""), reply([text("ok")], "stop")], outcome: "imports" },
  "user blocks": { history: [user([text("a"), text("b")])], outcome: "imports" },
  "user no blocks": { history: [user([]), reply([text("ok")], "stop")], outcome: "imports" },
  "user image": { history: [user([text("see"), png])], outcome: "imports" },
  "user unsupported image": { history: [user([{ type: "image", mimeType: "image/tiff", data: "SUkqAA==" }])], outcome: "imports" },
  "system update": { history: [{ role: "system", content: "later", sections: { a: "b" }, timestamp: 0 }, user("next")], outcome: "imports" },
  "stop text": { history: [reply([text("answer")], "stop")], outcome: "imports" },
  "stop texts": { history: [reply([text("one "), text("two")], "stop")], outcome: "imports" },
  "stop empty": { history: [reply([], "stop")], outcome: "imports" },
  "thinking only": { history: [reply([thinking({ thinkingSignature: "sig" })], "stop")], outcome: "imports" },
  "redacted thinking": { history: [reply([thinking({ redacted: true, thinkingSignature: "opaque" }), text("ok")], "stop")], outcome: "imports" },
  "length calls": { history: [reply([text("cut"), call("a", { arguments: { text: "partial" } })], "length"), result("a", [text('Tool call "echo" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.')], { isError: true })], outcome: "imports" },
  "length text": { history: [reply([text("cut")], "length")], outcome: "imports" },
  "tool round": { history: [reply([call("a", { thoughtSignature: "sig" })], "toolUse"), result("a")], outcome: "imports" },
  "parallel calls": { history: [reply([call("a"), call("b")], "toolUse"), result("b"), result("a")], outcome: "imports" },
  "text around calls": { history: [reply([text("before"), call("a"), text("after")], "toolUse"), result("a")], outcome: "imports" },
  "namespaced call": { history: [reply([call("a", { namespace: "tools" })], "toolUse"), result("a")], outcome: "imports" },
  "invalid arguments": { history: [reply([call("a", { arguments: {}, argumentsError: "not JSON: {" })], "toolUse"), result("a", [text("Validation failed")], { isError: true })], outcome: "imports" },
  "error result": { history: [reply([call("a")], "toolUse"), result("a", [text("failed")], { isError: true })], outcome: "imports" },
  "image result": { history: [reply([call("a")], "toolUse"), result("a", [text("shot"), png])], outcome: "imports" },
  "empty result": { history: [reply([call("a")], "toolUse"), result("a", [])], outcome: "imports" },
  "result metadata": { history: [reply([call("a")], "toolUse"), result("a", undefined, { details: { k: 1 }, usage, nestedCalls: { calls: [], complete: true }, durationMs: 5 })], outcome: "imports" },
  "call without result": { history: [reply([call("a")], "toolUse"), user("next")], outcome: "imports" },
  "partial batch": { history: [reply([call("a"), call("b")], "toolUse"), result("a")], outcome: "imports" },
  "error reply": { history: [reply([text("partial"), call("a")], "error", { errorMessage: "network" }), user("again")], outcome: "imports" },
  "aborted reply": { history: [reply([text("partial")], "aborted", { errorMessage: "aborted" }), user("again")], outcome: "imports" },
  "deferred reply": { history: [reply([], "deferred", { deferred: { provider: "openai", modelId: "m", api: "openai-responses", id: "r" } }), user("again")], outcome: "imports" },
  "reply metadata": { history: [reply([text("ok")], "stop", { responseModel: "m2", responseId: "r", providerThinkingLevel: "high", thinkingLevel: "high", diagnostics: [], rawStopReason: "end_turn", endTurn: true, durationMs: 9 })], outcome: "imports" },
  "pending reply": { history: [reply([text("streaming")], "pending")], outcome: { refused: "a reply still streaming is not one Pi keeps in a history" } },
  "error message on a kept reply": { history: [reply([text("ok")], "stop", { errorMessage: "?" })], outcome: "imports" },
  "toolUse without calls": { history: [reply([text("ok")], "toolUse")], outcome: { refused: "Pi's providers end a turn as toolUse only with calls" } },
  "calls on a stop reply": { history: [reply([call("a")], "stop"), result("a")], outcome: { refused: "Pi's providers end a turn with calls as toolUse; Pi does not run calls of another" } },
  "duplicate call ids": { history: [reply([call("a")], "toolUse"), result("a"), reply([call("a")], "toolUse"), result("a")], outcome: { refused: "a call id answered twice: which result goes with which call is not known" } },
  "result of no open call": { history: [reply([call("a")], "toolUse"), user("gap"), result("a")], outcome: { refused: "a result for no open call: replayed, it would answer a call it does not" } },
  "result name mismatch": { history: [reply([call("a")], "toolUse"), result("a", undefined, { toolName: "other" })], outcome: { refused: "a result naming another tool than its call's" } },
} satisfies Record<string, { history: Message[]; outcome: Outcome }>;
type Case = keyof typeof CASES;
type Note = Case | `not imported: ${string}`;

// Where each role, block type, stop reason and field is covered.
const ROLES = { system: "system update", user: "user text", assistant: "stop text", toolResult: "tool round" } satisfies Record<Message["role"], Note>;
const USER_BLOCKS = { text: "user blocks", image: "user image" } satisfies Record<Exclude<UserMessage["content"], string>[number]["type"], Note>;
const ASSISTANT_BLOCKS = { text: "stop text", thinking: "thinking only", toolCall: "tool round" } satisfies Record<AssistantMessage["content"][number]["type"], Note>;
const RESULT_BLOCKS = { text: "tool round", image: "image result" } satisfies Record<ToolResultMessage["content"][number]["type"], Note>;
const STOP_REASONS = { stop: "stop text", length: "length text", toolUse: "tool round", error: "error reply", aborted: "aborted reply", deferred: "deferred reply", pending: "pending reply" } satisfies Record<StopReason, Note>;
const FIELDS = {
  system: { role: "system update", content: "system update", sections: "system update", toolsAdded: "not imported: the current tools are the request's", toolsRemoved: "not imported: the current tools are the request's", timestamp: "not imported: Antigravity stamps its own" } satisfies Record<keyof SystemMessage, Note>,
  user: { role: "user text", content: "user blocks", timestamp: "not imported: Antigravity stamps its own" } satisfies Record<keyof UserMessage, Note>,
  assistant: {
    role: "stop text", content: "stop texts", stopReason: "length text", errorMessage: "error message on a kept reply", deferred: "deferred reply",
    api: "reply metadata", provider: "reply metadata", model: "reply metadata", responseModel: "reply metadata", responseId: "reply metadata", providerThinkingLevel: "reply metadata",
    thinkingLevel: "reply metadata", diagnostics: "reply metadata", usage: "reply metadata", rawStopReason: "reply metadata", endTurn: "reply metadata", timestamp: "reply metadata", durationMs: "reply metadata",
  } satisfies Record<keyof AssistantMessage, Note>,
  toolResult: {
    role: "tool round", toolCallId: "result of no open call", toolName: "result name mismatch", content: "empty result", isError: "error result",
    details: "result metadata", usage: "result metadata", nestedCalls: "result metadata", timestamp: "result metadata", durationMs: "result metadata",
  } satisfies Record<keyof ToolResultMessage, Note>,
  text: { type: "stop text", text: "stop text", textSignature: "not imported: Antigravity signs nothing it did not write" } satisfies Record<keyof TextContent, Note>,
  thinking: { type: "thinking only", thinking: "thinking only", thinkingSignature: "thinking only", redacted: "redacted thinking" } satisfies Record<keyof ThinkingContent, Note>,
  image: { type: "user image", data: "user image", mimeType: "user unsupported image" } satisfies Record<keyof ImageContent, Note>,
  toolCall: { type: "tool round", id: "duplicate call ids", name: "result name mismatch", arguments: "tool round", thoughtSignature: "tool round", namespace: "namespaced call", argumentsError: "invalid arguments" } satisfies Record<keyof ToolCall, Note>,
};

test("every history shape Pi defines imports, or is refused for the reason given", () => {
  const notes = [ROLES, USER_BLOCKS, ASSISTANT_BLOCKS, RESULT_BLOCKS, STOP_REASONS, ...Object.values(FIELDS)].flatMap((r) => Object.values(r) as string[]);
  for (const note of notes) assert.ok(note.startsWith("not imported: ") || note in CASES, note);
  const wrong = (Object.entries(CASES) as [Case, (typeof CASES)[Case]][]).filter(([, { history, outcome }]) => {
    const messages: Message[] = [user("start"), ...history];
    return (prepareHistory(replayed(messages.filter((m) => m.role !== "system"))) !== undefined) !== (outcome === "imports");
  });
  assert.deepEqual(wrong.map(([name]) => name), []);
});
