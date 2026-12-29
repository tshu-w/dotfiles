// Adapted from pi-claude-bridge (MIT), copyright 2026 Eli Dickinson. See LICENSE.
import { renderSystemMessageUpdate, type Message as PiMessage } from "@earendil-works/pi-ai";
import type { Message as SessionMessage, ContentBlock, ToolResultBlock } from "cc-session-io";
import { withoutPiDefaults } from "./system-prompt.ts";

export const PROVIDER_ID = "claude-code";
export type McpContent = Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
export interface McpResult { content: McpContent; isError?: boolean; }
type RawContent = string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

export function sanitizeToolId(id: string, cache: Map<string, string>): string {
  let clean = cache.get(id); if (!clean) cache.set(id, clean = id.replace(/[^a-zA-Z0-9_-]/g, "_")); return clean;
}
export const mapPiToolNameToSdk = (name: string): string => name ? `mcp__pi__${name}` : "";

export function messageContentToText(content: RawContent): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = []; let hasText = false;
  for (const b of content) if (b.type === "text" && b.text) { parts.push(b.text); hasText = true; } else if (b.type !== "text" && b.type !== "image") parts.push(`[${b.type}]`);
  return hasText ? parts.join("\n") : "";
}

export function toolResultToMcpContent(content: RawContent): McpContent {
  if (typeof content === "string") return [{ type: "text", text: content || "" }];
  if (!Array.isArray(content)) return [{ type: "text", text: "" }];
  const blocks: McpContent = [];
  for (const b of content) if (b.type === "text" && b.text) blocks.push({ type: "text", text: b.text }); else if (b.type === "image" && b.data && b.mimeType) blocks.push({ type: "image", data: b.data, mimeType: b.mimeType });
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}

// The image types Claude takes; another stops the request ("an image in the conversation could not be processed").
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]), IMAGE_OMITTED = "[Pi omitted an image]";

function toAnthropicBlocks(content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>, includeUnknown: boolean): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const b of content) {
    if (b.type === "text" && b.text) blocks.push({ type: "text", text: b.text });
    else if (b.type === "image" && b.data && b.mimeType) blocks.push(IMAGE_TYPES.has(b.mimeType) ? { type: "image", source: { type: "base64", media_type: b.mimeType, data: b.data } } : { type: "text", text: IMAGE_OMITTED });
    else if (includeUnknown && b.type !== "text" && b.type !== "image") blocks.push({ type: "text", text: `[${b.type}]` });
  }
  return blocks;
}

/** The messages a history replays: all but failed replies, as Pi's providers leave them out. */
export const replayed = <M extends PiMessage>(messages: readonly M[]): M[] =>
  messages.filter((m) => m.role !== "assistant" || (m.stopReason !== "aborted" && m.stopReason !== "error"));

export function convertPiMessages(messages: PiMessage[], modelId: string): { anthropicMessages: SessionMessage[] } {
  const anthropicMessages: SessionMessage[] = [], sanitizedIds = new Map<string, string>();
  let turnResults: { role: "user"; content: ToolResultBlock[] } | null = null, turnAssistantIdx: number | null = null;
  for (const msg of messages) {
    if (msg.role === "system") {
      const text = renderSystemMessageUpdate({ ...msg, sections: withoutPiDefaults(msg.sections ?? {}) });
      if (text) anthropicMessages.push({ role: "user", content: `<system-reminder>\n${text}\n</system-reminder>` });
    } else if (msg.role === "user") {
      if (Array.isArray(msg.content)) { const parts = toAnthropicBlocks(msg.content, false); anthropicMessages.push({ role: "user", content: parts.length ? parts : msg.content.some((b) => b.type === "image") ? "[image]" : "[empty]" }); }
      else anthropicMessages.push({ role: "user", content: (typeof msg.content === "string" && msg.content) || "[empty]" });
    } else if (msg.role === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : []; if (!content.length) continue;
      const blocks: ContentBlock[] = [];
      for (const b of content) {
        if (b.type === "text" && b.text) blocks.push({ type: "text", text: b.text });
        else if (b.type === "thinking" && msg.provider === PROVIDER_ID && msg.model === modelId && b.thinkingSignature) {
          blocks.push(b.redacted ? ({ type: "redacted_thinking", data: b.thinkingSignature } as unknown as ContentBlock) : { type: "thinking", thinking: b.thinking ?? "", signature: b.thinkingSignature });
        } else if (b.type === "toolCall") blocks.push({ type: "tool_use", id: sanitizeToolId(b.id, sanitizedIds), name: mapPiToolNameToSdk(b.name), input: b.arguments ?? {} });
      }
      if (!blocks.length) blocks.push({ type: "text", text: "[incompatible content omitted]" });
      turnResults = null; turnAssistantIdx = anthropicMessages.length; anthropicMessages.push({ role: "assistant", content: blocks });
    } else if (msg.role === "toolResult") {
      const hasImage = Array.isArray(msg.content) && msg.content.some((b) => b.type === "image" && b.data && b.mimeType);
      const content = (hasImage ? toAnthropicBlocks(msg.content as any[], true) : messageContentToText(msg.content)) || `(${mapPiToolNameToSdk(msg.toolName)} completed with no output)`;
      const block: ToolResultBlock = { type: "tool_result", tool_use_id: sanitizeToolId(msg.toolCallId, sanitizedIds), content, is_error: msg.isError };
      if (turnResults) turnResults.content.push(block);
      else { turnResults = { role: "user", content: [block] }; anthropicMessages.splice(turnAssistantIdx === null ? anthropicMessages.length : turnAssistantIdx + 1, 0, turnResults); }
    }
  }
  return { anthropicMessages };
}
