import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function requestMaxTokens(payload: unknown): number | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
  for (const f of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    const v = (payload as Record<string, unknown>)[f];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
}

export const outputWasClamped = (payload: unknown, configured: number | undefined): boolean => {
  const effective = requestMaxTokens(payload);
  return effective !== undefined && configured !== undefined && effective < configured;
};

export function classifyAssistantMessage(message: AssistantMessage, wasOutputClamped: boolean): AssistantMessage {
  if (!wasOutputClamped || message.stopReason === "error" || message.stopReason === "aborted"
    || message.content.some((b) => b.type === "toolCall" || (b.type === "text" && b.text.trim().length > 0))) return message;
  return { ...message, stopReason: "error", errorMessage: "context_length_exceeded: output budget was clamped before an empty assistant response" };
}

export function registerClampedOutput(pi: ExtensionAPI): void {
  let clamped = false;
  pi.on("before_provider_request", (e, ctx) => { clamped = outputWasClamped(e.payload, ctx.model?.maxTokens); });
  pi.on("message_end", (e) => {
    if (e.message.role === "user") { clamped = false; return; }
    if (e.message.role !== "assistant") return;
    const was = clamped; clamped = false;
    const msg = classifyAssistantMessage(e.message, was);
    if (msg !== e.message) return { message: msg };
  });
}
