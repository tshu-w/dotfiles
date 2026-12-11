import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function registerCodex(pi: ExtensionAPI): void {
  let model: ExtensionContext["model"];
  pi.on("session_start", (_event, ctx) => { model = ctx.model; });
  pi.on("model_select", (event) => { model = event.model; });
  pi.on("before_provider_request", (event) => {
    if (model?.provider !== "openai" || model.api !== "openai-responses" || !isObj(event.payload)) return;
    const text = isObj(event.payload.text) ? event.payload.text : {};
    if (text.verbosity === undefined) return { ...event.payload, text: { ...text, verbosity: "low" } };
  });
}
