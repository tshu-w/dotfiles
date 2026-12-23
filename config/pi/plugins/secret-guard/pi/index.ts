/** Secret Guard blocks model tool access to credential files and redacts secrets from tool output. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { blockReason, REDACTION_MESSAGE, scrubOptions } from "../core/guard.ts";
import { scrubOutput } from "../core/redact.ts";

const REDACTION_NOTICE = `[${REDACTION_MESSAGE}]`;
const PATH_TOOLS = new Set(["read", "write", "edit", "grep"]);

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    const input = event.input as { path?: string; command?: string };
    const target = event.toolName === "bash" ? input.command : PATH_TOOLS.has(event.toolName) ? input.path : undefined;
    if (!target) return;
    const reason = blockReason(event.toolName === "bash" ? { command: target } : { path: target });
    if (reason) return { block: true, reason };
  });

  pi.on("tool_result", async (event) => {
    const { configLike, ...options } = scrubOptions(event.toolName, (event.input as { path?: string }).path);
    const hasSecret = (value: unknown): boolean =>
      typeof value === "string"
        ? scrubOutput(value, options) !== value
        : !!value && typeof value === "object" && Object.values(value).some(hasSecret);

    let changed = false;
    const content = event.content.map((part) => {
      if (part.type !== "text") return part;
      const text = scrubOutput(part.text, options);
      if (text !== part.text) changed = true;
      return { ...part, text };
    });

    if (!changed && !hasSecret(event.structuredContent) && !(configLike && hasSecret(JSON.stringify(event.structuredContent)))) {
      return;
    }

    // Omit structuredContent so Pi drops unsafe structured payloads; notice follows any tool footer.
    return { content: [...content, { type: "text" as const, text: REDACTION_NOTICE }] };
  });
}
