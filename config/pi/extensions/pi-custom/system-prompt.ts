import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getSystemMessageText, type AssistantMessage, type AssistantMessageEventStream, type Model, type SystemMessage } from "@earendil-works/pi-ai";

const DEFAULT_DOCS = /^<docs>\nPi documentation \([^\n]*\):\n(?:- [^\n]*\n)+<\/docs>$/;
const DEFAULT_PREAMBLE = /^You are [^\n]* inside pi, a coding agent harness\. (?:You help|Help) users [^.\n]*\.$/;

export function withoutPiDefaults<T extends string | null>(sections: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(sections).filter(([name, value]) => {
    const pattern = name === "docs" ? DEFAULT_DOCS : name === "preamble" ? DEFAULT_PREAMBLE : undefined;
    return !pattern || (value !== null && !pattern.test(value));
  })) as Record<string, T>;
}

const regexCache = new Map<string, RegExp>();
export function rewriteToolReferences(text: string, names: Map<string, string>): string {
  if (!names.size) return text;
  const sorted = [...names].sort((a, b) => b[1].length - a[1].length), toMcp = new Map(sorted.map(([m, p]) => [p, m]));
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), alt = sorted.map(([, p]) => esc(p)).join("|");
  let re = regexCache.get(alt);
  if (!re) {
    const ext = sorted.filter(([, p]) => /^tool[^\w]/.test(p)).map(([, p]) => esc(p.slice(4)));
    const toolWord = ` tool(?![\\w(]${ext.length ? `|(?:${ext.join("|")})(?=\\(| tool\\b)` : ""})`;
    re = new RegExp(`^(- )(${alt})(?=:)|\`(${alt})\`|\\b(Use (?:the )?)(${alt})(?![\\w./-])(${toolWord})?|(?<![\\w./-])(${alt})(?:(?=\\(| tool\\()|(${toolWord}))`, "gm");
    if (regexCache.size >= 64) regexCache.clear();
    regexCache.set(alt, re);
  }
  return text.replace(re, (m, p1, n1, n2, p3, n3, s3 = "", n4, s4 = "", offset: number) =>
    n1 ? `${p1}${toMcp.get(n1)}` : n2 ? `\`${toMcp.get(n2)}\`` : n3 ? `${p3}${toMcp.get(n3)}${s3}`
      : n4 === "tool" && !s4 && text[offset + 4] !== "(" ? m : `${toMcp.get(n4)}${s4}`);
}

export function projectSystemPrompt(message: SystemMessage, names: Map<string, string>): string {
  const sections = withoutPiDefaults(message.sections!);
  for (const name of ["tools", "rules", "skills"]) if (sections[name]) sections[name] = rewriteToolReferences(sections[name], names);
  return getSystemMessageText({ ...message, sections });
}

export const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const bridgeStateDir = (name: string) => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi", name);
export const stateFilePath = (dir: string, id: string): string => join(dir, `${createHash("sha256").update(id).digest("hex")}.json`);
export const readJson = <T>(path: string): T | undefined => { try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return; } };
export function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); renameSync(temp, path);
}
export function bindAbort(signal: AbortSignal | undefined, fn: () => void): (() => void) | undefined {
  if (!signal) return;
  signal.addEventListener("abort", fn, { once: true }); return () => signal.removeEventListener("abort", fn);
}
export const outputFor = (model: Model<any>): AssistantMessage => ({
  role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "pending", timestamp: Date.now(),
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
export function finishStream(stream: AssistantMessageEventStream, message: AssistantMessage, reason: AssistantMessage["stopReason"], errorMessage?: string): void {
  message.stopReason = reason; if (errorMessage !== undefined) message.errorMessage = errorMessage;
  stream.push(reason === "error" || reason === "aborted" ? { type: "error", reason, error: message } : { type: "done", reason: reason as "stop" | "length" | "toolUse", message });
  stream.end();
}
