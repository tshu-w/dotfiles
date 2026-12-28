// What the guard decides, for any host: which credential path a tool call names, and which redaction rules a tool's
// output gets. The hosts map their tools' arguments to a path or a command, and apply the result.

import { isConfigLikePath, type ScrubOptions, scrubOutput } from "./redact.ts";

/** Told to the model after a redaction. */
export const REDACTION_MESSAGE = "Secret Guard redacted sensitive values. Do not copy `[REDACTED]` back into files.";

const BLOCKED_PATHS = [
  ".authinfo.gpg", ".authinfo", ".netrc", ".gnupg/", ".ssh/id_", ".aws/credentials",
  ".config/gh/hosts.yml", ".docker/config.json", ".vault-token", ".password-store/",
  ".config/git/credentials", ".git-credentials",
];

/** A tool's file path, or a shell command (its quotes, escapes and line continuations taken out before matching). */
export type Target = { readonly path: string } | { readonly command: string };

/** Why a call naming `target` is blocked, or `undefined` when it names no credential path. */
export function blockReason(target: Target): string | undefined {
  const isCommand = "command" in target;
  const lower = (isCommand ? target.command : target.path).toLowerCase();
  const norm = isCommand
    ? lower.replace(/\\\r?\n/g, "").replace(/\\(.)/gs, "$1").replace(/\$?['"]/g, "")
    : lower.replace(/\\/g, "/");
  const hit = BLOCKED_PATHS.find((pat) => norm.includes(pat));
  return hit && `${isCommand ? "Sensitive path in command" : "Sensitive file"} (${hit})`;
}

/**
 * The rules for a tool's output: a read of a config-like file gets every rule, a read of any other file only the
 * always-on ones (source declarations stay), every other tool's output also environment assignments.
 */
export function scrubOptions(toolName: string, path: unknown): ScrubOptions & { readonly configLike: boolean } {
  const configLike = toolName === "read" && isConfigLikePath(path);
  return { envAssignments: toolName !== "read" || configLike, genericFields: configLike, configLike };
}

/**
 * `value` with every string in it scrubbed, object keys too, but an image block's data (`{ type: "image", data,
 * mimeType }`: base64 could match a rule); the same value when nothing changed.
 */
export function scrubJson<T>(value: T, options: ScrubOptions): T {
  if (typeof value === "string") return scrubOutput(value, options) as T;
  if (value === null || typeof value !== "object") return value;
  const block = value as { type?: unknown; data?: unknown; mimeType?: unknown };
  const image = block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string";
  let changed = false;
  const scrub = (item: unknown) => {
    const next = scrubJson(item, options);
    if (next !== item) changed = true;
    return next;
  };
  const next = Array.isArray(value)
    ? value.map(scrub)
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => (image && key === "data" ? [key, item] : [scrub(key), scrub(item)])),
      );
  return changed ? (next as T) : value;
}
