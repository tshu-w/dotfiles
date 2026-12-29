// Every message shape Pi's history can hold (pi-ai 1.12's `Message`), through this bridge's import into a Claude Code
// session: each case imports as a session Claude Code can resume, every tool use answered and every answer one of a
// tool use (cc-session-io's import pairs them); none is refused. The records below name every role, block type, stop reason and
// field of those types; `npm run check` fails on one Pi adds until it is placed in them.

import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, ImageContent, Message, StopReason, SystemMessage, TextContent, ThinkingContent, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { createSession } from "cc-session-io";
import { convertPiMessages, replayed } from "../core/convert.ts";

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

// Each case is a history after a first user message; the import sees what the bridge passes it: no failed replies
// (`replayed`).
const CASES = {
  "user text": { history: [user("plain")] },
  "user empty text": { history: [user(""), reply([text("ok")], "stop")] },
  "user blocks": { history: [user([text("a"), text("b")])] },
  "user no blocks": { history: [user([]), reply([text("ok")], "stop")] },
  "user image": { history: [user([text("see"), png])] },
  "user unsupported image": { history: [user([{ type: "image", mimeType: "image/tiff", data: "SUkqAA==" }])] },
  "system update": { history: [{ role: "system", content: "later", sections: { a: "b" }, timestamp: 0 }, user("next")] },
  "stop text": { history: [reply([text("answer")], "stop")] },
  "stop texts": { history: [reply([text("one "), text("two")], "stop")] },
  "stop empty": { history: [reply([], "stop")] },
  "thinking only": { history: [reply([thinking({ thinkingSignature: "sig" })], "stop")] },
  "redacted thinking": { history: [reply([thinking({ redacted: true, thinkingSignature: "opaque" }), text("ok")], "stop")] },
  "length calls": { history: [reply([text("cut"), call("a", { arguments: { text: "partial" } })], "length"), result("a", [text('Tool call "echo" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.')], { isError: true })] },
  "length text": { history: [reply([text("cut")], "length")] },
  "tool round": { history: [reply([call("a", { thoughtSignature: "sig" })], "toolUse"), result("a")] },
  "parallel calls": { history: [reply([call("a"), call("b")], "toolUse"), result("b"), result("a")] },
  "text around calls": { history: [reply([text("before"), call("a"), text("after")], "toolUse"), result("a")] },
  "namespaced call": { history: [reply([call("a", { namespace: "tools" })], "toolUse"), result("a")] },
  "invalid arguments": { history: [reply([call("a", { arguments: {}, argumentsError: "not JSON: {" })], "toolUse"), result("a", [text("Validation failed")], { isError: true })] },
  "error result": { history: [reply([call("a")], "toolUse"), result("a", [text("failed")], { isError: true })] },
  "image result": { history: [reply([call("a")], "toolUse"), result("a", [text("shot"), png])] },
  "empty result": { history: [reply([call("a")], "toolUse"), result("a", [])] },
  "result metadata": { history: [reply([call("a")], "toolUse"), result("a", undefined, { details: { k: 1 }, usage, nestedCalls: { calls: [], complete: true }, durationMs: 5 })] },
  "call without result": { history: [reply([call("a")], "toolUse"), user("next")] },
  "partial batch": { history: [reply([call("a"), call("b")], "toolUse"), result("a")] },
  "error reply": { history: [reply([text("partial"), call("a")], "error", { errorMessage: "network" }), user("again")] },
  "aborted reply": { history: [reply([text("partial")], "aborted", { errorMessage: "aborted" }), user("again")] },
  "deferred reply": { history: [reply([], "deferred", { deferred: { provider: "openai", modelId: "m", api: "openai-responses", id: "r" } }), user("again")] },
  "reply metadata": { history: [reply([text("ok")], "stop", { responseModel: "m2", responseId: "r", providerThinkingLevel: "high", thinkingLevel: "high", diagnostics: [], rawStopReason: "end_turn", endTurn: true, durationMs: 9 })] },
  "pending reply": { history: [reply([text("streaming")], "pending")] },
  "error message on a kept reply": { history: [reply([text("ok")], "stop", { errorMessage: "?" })] },
  "toolUse without calls": { history: [reply([text("ok")], "toolUse")] },
  "calls on a stop reply": { history: [reply([call("a")], "stop"), result("a")] },
  "duplicate call ids": { history: [reply([call("a")], "toolUse"), result("a"), reply([call("a")], "toolUse"), result("a")] },
  "result of no open call": { history: [reply([call("a")], "toolUse"), user("gap"), result("a")] },
  "result name mismatch": { history: [reply([call("a")], "toolUse"), result("a", undefined, { toolName: "other" })] },
} satisfies Record<string, { history: Message[] }>;
type Case = keyof typeof CASES;
type Note = Case | `not imported: ${string}`;

// Where each role, block type, stop reason and field is covered.
const ROLES = { system: "system update", user: "user text", assistant: "stop text", toolResult: "tool round" } satisfies Record<Message["role"], Note>;
const USER_BLOCKS = { text: "user blocks", image: "user image" } satisfies Record<Exclude<UserMessage["content"], string>[number]["type"], Note>;
const ASSISTANT_BLOCKS = { text: "stop text", thinking: "thinking only", toolCall: "tool round" } satisfies Record<AssistantMessage["content"][number]["type"], Note>;
const RESULT_BLOCKS = { text: "tool round", image: "image result" } satisfies Record<ToolResultMessage["content"][number]["type"], Note>;
const STOP_REASONS = { stop: "stop text", length: "length text", toolUse: "tool round", error: "error reply", aborted: "aborted reply", deferred: "deferred reply", pending: "pending reply" } satisfies Record<StopReason, Note>;
const FIELDS = {
  system: { role: "system update", content: "system update", sections: "system update", toolsAdded: "not imported: the current tools are the request's", toolsRemoved: "not imported: the current tools are the request's", timestamp: "not imported: Claude Code stamps its own" } satisfies Record<keyof SystemMessage, Note>,
  user: { role: "user text", content: "user blocks", timestamp: "not imported: Claude Code stamps its own" } satisfies Record<keyof UserMessage, Note>,
  assistant: {
    role: "stop text", content: "stop texts", stopReason: "length text", errorMessage: "error message on a kept reply", deferred: "deferred reply",
    api: "reply metadata", provider: "reply metadata", model: "reply metadata", responseModel: "reply metadata", responseId: "reply metadata", providerThinkingLevel: "reply metadata",
    thinkingLevel: "reply metadata", diagnostics: "reply metadata", usage: "reply metadata", rawStopReason: "reply metadata", endTurn: "reply metadata", timestamp: "reply metadata", durationMs: "reply metadata",
  } satisfies Record<keyof AssistantMessage, Note>,
  toolResult: {
    role: "tool round", toolCallId: "result of no open call", toolName: "result name mismatch", content: "empty result", isError: "error result",
    details: "result metadata", usage: "result metadata", nestedCalls: "result metadata", timestamp: "result metadata", durationMs: "result metadata",
  } satisfies Record<keyof ToolResultMessage, Note>,
  text: { type: "stop text", text: "stop text", textSignature: "not imported: Claude Code signs nothing it did not write" } satisfies Record<keyof TextContent, Note>,
  thinking: { type: "thinking only", thinking: "thinking only", thinkingSignature: "thinking only", redacted: "redacted thinking" } satisfies Record<keyof ThinkingContent, Note>,
  image: { type: "user image", data: "user image", mimeType: "user unsupported image" } satisfies Record<keyof ImageContent, Note>,
  toolCall: { type: "tool round", id: "duplicate call ids", name: "result name mismatch", arguments: "tool round", thoughtSignature: "tool round", namespace: "namespaced call", argumentsError: "invalid arguments" } satisfies Record<keyof ToolCall, Note>,
};

// Which tool uses of an imported session go unanswered or are answered more than once, and which answers have no tool
// use before them.
function unpaired(records: { message?: { role: string; content: unknown } }[]): string[] {
  const wrong: string[] = [];
  const blocks = (m: { content: unknown }) => (Array.isArray(m.content) ? m.content : []) as { type: string; id?: string; tool_use_id?: string }[];
  const messages = records.flatMap((r) => (r.message ? [r.message] : []));
  messages.forEach((m, i) => {
    const uses = m.role === "assistant" ? blocks(m).filter((b) => b.type === "tool_use").map((b) => b.id) : [];
    const answers = messages[i + 1]?.role === "user" ? blocks(messages[i + 1]!).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id) : [];
    for (const id of uses) { const n = answers.filter((a) => a === id).length; if (n !== 1) wrong.push(`${id} answered ${n} times`); }
    const before = new Set(messages[i - 1]?.role === "assistant" ? blocks(messages[i - 1]!).filter((b) => b.type === "tool_use").map((b) => b.id) : []);
    if (m.role === "user") for (const b of blocks(m)) if (b.type === "tool_result" && !before.has(b.tool_use_id)) wrong.push(`answer of no use ${b.tool_use_id}`);
  });
  return wrong;
}

test("every history shape Pi defines imports as a session whose tool uses and answers pair", () => {
  const notes = [ROLES, USER_BLOCKS, ASSISTANT_BLOCKS, RESULT_BLOCKS, STOP_REASONS, ...Object.values(FIELDS)].flatMap((r) => Object.values(r) as string[]);
  for (const note of notes) assert.ok(note.startsWith("not imported: ") || note in CASES, note);
  const wrong = (Object.entries(CASES) as [Case, (typeof CASES)[Case]][]).flatMap(([name, { history }]) => {
    const session = createSession({ projectPath: "/history-shapes", model: "m", claudeDir: "/nonexistent" });
    const kept = replayed([user("start"), ...history]);
    session.importMessages(convertPiMessages(kept, "m").anthropicMessages);
    const records = session.messages as never as { message?: { role: string; content: unknown } }[];
    // Every call the history keeps is a tool use of the session, answered by its own result where it has one.
    const calls = kept.flatMap((m) => (m.role === "assistant" ? m.content.filter((b) => b.type === "toolCall") : [])).length;
    const answered = new Set(kept.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])));
    const blocks = (role: string) => records.flatMap((r) => (r.message?.role === role && Array.isArray(r.message.content) ? r.message.content : [])) as { type: string; id?: string; content?: unknown }[];
    const uses = blocks("assistant").filter((b) => b.type === "tool_use");
    const filled = blocks("user").filter((b) => b.type === "tool_result" && b.content === "[no tool result recorded]").length;
    const missing = uses.filter((u) => !answered.has(u.id!)).length;
    // Each result's text answers its own call.
    const answers = new Map(blocks("user").filter((b) => b.type === "tool_result").map((b) => [(b as { tool_use_id?: string }).tool_use_id, typeof b.content === "string" ? b.content : (b.content as { text?: string }[]).map((c) => c.text ?? "").join("\n")]));
    const crossed = kept.flatMap((m) => (m.role === "toolResult" ? m.content.filter((b) => b.type === "text" && b.text).map((b) => [m.toolCallId, (b as TextContent).text] as const) : []))
      .filter(([id, t]) => !answers.get(id)?.includes(t)).map(([id]) => `result of ${id} not its own`);
    return [...unpaired(records), ...crossed, ...(uses.length === calls ? [] : [`${uses.length} tool uses for ${calls} calls`]), ...(filled === missing ? [] : [`${filled} results filled in for ${missing} calls without one`])].map((problem) => `${name}: ${problem}`);
  });
  assert.deepEqual(wrong, []);
});

test("a user message without content imports as an empty one", () => {
  assert.deepEqual(convertPiMessages([user([])], "m").anthropicMessages, [{ role: "user", content: "[empty]" }]);
});

test("an image Claude Code cannot read imports as a placeholder where it was", () => {
  const tiff: ImageContent = { type: "image", mimeType: "image/tiff", data: "SUkqAA==" };
  const converted = convertPiMessages([user([text("see"), tiff, png]), reply([call("a")], "toolUse"), result("a", [text("shot"), tiff])], "m").anthropicMessages;
  assert.deepEqual(converted[0]!.content, [{ type: "text", text: "see" }, { type: "text", text: "[Pi omitted an image]" }, { type: "image", source: { type: "base64", media_type: "image/png", data: png.data } }]);
  assert.deepEqual((converted[2]!.content as { content: unknown }[])[0]!.content, [{ type: "text", text: "shot" }, { type: "text", text: "[Pi omitted an image]" }]);
});
