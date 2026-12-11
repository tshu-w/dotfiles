/** Secret Guard blocks model tool access to credential files and redacts secrets from tool output. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isConfigLikePath, scrubOutput } from "./redact.js";

const REDACTION_NOTICE = "[Secret Guard redacted sensitive values. Do not copy [REDACTED] back into files.]";
const PATH_TOOLS = new Set(["read", "write", "edit", "grep"]);
const BLOCKED_PATHS = [
  ".authinfo.gpg", ".authinfo", ".netrc", ".gnupg/", ".ssh/id_", ".aws/credentials",
  ".config/gh/hosts.yml", ".docker/config.json", ".vault-token", ".password-store/",
  ".config/git/credentials", ".git-credentials",
];

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    const input = event.input as { path?: string; command?: string };
    const isBash = event.toolName === "bash";
    const target = isBash ? input.command : PATH_TOOLS.has(event.toolName) ? input.path : undefined;
    if (!target) return;
    const lower = target.toLowerCase();
    const norm = isBash
      ? lower.replace(/\\\r?\n/g, "").replace(/\\(.)/gs, "$1").replace(/\$?['"]/g, "")
      : lower.replace(/\\/g, "/");
    const hit = BLOCKED_PATHS.find((pat) => norm.includes(pat));
    if (hit) return { block: true, reason: `${isBash ? "Sensitive path in command" : "Sensitive file"} (${hit})` };
  });

  pi.on("tool_result", async (event) => {
    const configLike = event.toolName === "read" && isConfigLikePath((event.input as { path?: string }).path);
    const options = { envAssignments: event.toolName !== "read" || configLike, genericFields: configLike };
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
