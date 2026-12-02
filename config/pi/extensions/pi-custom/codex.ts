// codex.ts — OpenAI request tweaks: low verbosity for OpenAI Responses models.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Model = NonNullable<ExtensionContext["model"]>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ─── Registration ────────────────────────────────────────────────────────────

export function registerCodex(pi: ExtensionAPI): void {
  let model: Model | undefined;

  pi.on("session_start", (_event, ctx) => {
    model = ctx.model;
  });

  pi.on("model_select", (event) => {
    model = event.model;
  });

  // Like Codex CLI and Pi's codex transport, ask OpenAI Responses models for low verbosity.
  pi.on("before_provider_request", (event) => {
    if (model?.provider !== "openai" || model.api !== "openai-responses" || !isRecord(event.payload)) return undefined;
    const text = isRecord(event.payload.text) ? event.payload.text : {};
    if (text.verbosity !== undefined) return undefined;
    return { ...event.payload, text: { ...text, verbosity: "low" } };
  });
}
