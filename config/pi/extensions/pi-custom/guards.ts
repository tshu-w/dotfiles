import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ANSI_C_SIMPLE: Record<string, number> = { a: 7, b: 8, e: 27, E: 27, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, "'": 39, '"': 34, "?": 63 };
const ANSI_C_RE = /\\(?:([abefnrtv\\'"?E])|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|c([\s\S]))/g;
function decodeAnsiCBytes(s: string): number[] {
  const bytes: number[] = [];
  let last = 0;
  for (const m of s.matchAll(ANSI_C_RE)) {
    if (m.index > last) bytes.push(...Buffer.from(s.slice(last, m.index)));
    const [full, simple, x, u, U, oct, ctrl] = m;
    if (simple) bytes.push(ANSI_C_SIMPLE[simple]!);
    else if (x) bytes.push(parseInt(x, 16));
    else if (oct) bytes.push(parseInt(oct, 8) & 0xff);
    else if (ctrl) bytes.push((ctrl.toUpperCase().charCodeAt(0) ^ 0x40) & 0xff);
    else { const cp = parseInt((u ?? U)!, 16); bytes.push(...Buffer.from(cp <= 0x10ffff ? String.fromCodePoint(cp) : full)); }
    last = m.index + full.length;
  }
  if (last < s.length) bytes.push(...Buffer.from(s.slice(last)));
  const nul = bytes.indexOf(0);
  return nul === -1 ? bytes : bytes.slice(0, nul);
}

function parseShellCommands(input: string): Array<{ cmd: string; args: string[] }> {
  const commands: Array<{ cmd: string; args: string[] }> = [];
  let words: string[] = [], buf = "", quote: "'" | '"' | null = null, escaped = false, heredoc: { delim: string; stripTabs: boolean } | null = null;
  const arith: number[] = [];
  const flushWord = () => { if (buf.length) { words.push(buf); buf = ""; } };
  const skipComment = (from: number) => { const nl = input.indexOf("\n", from); return nl === -1 ? input.length : nl - 1; };
  const flushCmd = () => {
    flushWord();
    let i = 0; while (i < words.length && ENV_RE.test(words[i]!)) i++;
    if (i < words.length) commands.push({ cmd: words[i]!.toLowerCase(), args: words.slice(i + 1) });
    words = [];
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) { buf += ch; escaped = false; continue; }
    if (ch === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = null; else buf += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "$" && input[i + 1] === "(" && input[i + 2] === "(") { arith.push(0); buf += "$(("; i += 2; continue; }
    if (arith.length) {
      if (ch === "(") arith[arith.length - 1]!++;
      else if (ch === ")") {
        if (arith[arith.length - 1]! > 0) arith[arith.length - 1]!--;
        else { arith.pop(); if (input[i + 1] === ")") { buf += "))"; i++; continue; } }
      }
      buf += ch; continue;
    }
    if (ch === "#" && !buf.length && (i === 0 || /[\s;|&<>()]/.test(input[i - 1]!))) { i = skipComment(i); continue; }
    if (ch === "<" && input[i + 1] === "<") {
      if (input[i + 2] === "<") { flushWord(); i += 2; continue; }
      let j = i + 2; const stripTabs = input[j] === "-"; if (stripTabs) j++; while (input[j] === " " || input[j] === "\t") j++;
      if (input[j] === "#") { flushWord(); i = skipComment(j); continue; }
      let delim = "";
      while (j < input.length && !/[ \t\n;|&<>()]/.test(input[j]!)) {
        if (input[j] === "\\") { if (++j < input.length && input[j] !== "\n") delim += input[j++]; }
        else if (input[j] === "$" && input[j + 1] === "'") {
          const bytes: number[] = [];
          while (input[j] === "$" && input[j + 1] === "'") {
            j += 2; let raw = "";
            while (j < input.length && input[j] !== "'") raw += input[j] === "\\" && j + 1 < input.length ? input[j++]! + input[j++]! : input[j++]!;
            if (j < input.length) j++;
            bytes.push(...decodeAnsiCBytes(raw));
          }
          delim += Buffer.from(bytes).toString("utf8");
        } else if (input[j] === "$" && input[j + 1] === '"') j++;
        else if (input[j] === "'" || input[j] === '"') {
          const q = input[j++];
          while (j < input.length && input[j] !== q) delim += q === '"' && input[j] === "\\" && /[$`"\\\n]/.test(input[j + 1] ?? "") ? (input[++j] === "\n" ? (j++, "") : input[j++]!) : input[j++]!;
          if (j < input.length) j++;
        }
        else if (input[j] === "$" && (input[j + 1] === "(" || input[j + 1] === "{")) {
          const open = input[j + 1]!, close = open === "(" ? ")" : "}";
          let depth = 0, q: "'" | '"' | null = null;
          delim += input[j++];
          while (j < input.length) {
            const c = input[j++]!; delim += c;
            if (c === "\\" && q !== "'" && j < input.length) { delim += input[j++]!; continue; }
            if (q) { if (c === q) q = null; continue; }
            if (c === "'" || c === '"') { q = c; continue; }
            if (c === open) depth++; else if (c === close && --depth === 0) break;
          }
        } else if (input[j] === "`") {
          delim += input[j++];
          while (j < input.length) {
            if (input[j] === "\\" && j + 1 < input.length) { delim += input[j++]! + input[j++]!; continue; }
            const c = input[j++]!; delim += c;
            if (c === "`") break;
          }
        } else delim += input[j++];
      }
      if (delim) { flushWord(); heredoc = { delim, stripTabs }; i = j - 1; continue; }
    }
    if (ch === "\n") {
      flushCmd();
      if (heredoc !== null) {
        const { delim, stripTabs } = heredoc; heredoc = null; i++;
        while (i < input.length) {
          const end = input.indexOf("\n", i), line = end === -1 ? input.slice(i) : input.slice(i, end);
          if (line === delim || (stripTabs && line.replace(/^\t+/, "") === delim)) { i = end === -1 ? input.length - 1 : end; break; }
          i = end === -1 ? input.length : end + 1;
        }
      }
      continue;
    }
    if (ch === ";") { flushCmd(); continue; }
    if (ch === "&" || ch === "|") { flushCmd(); if (input[i + 1] === ch) i++; continue; }
    if (ch === " " || ch === "\t" || ch === "\r") { flushWord(); continue; }
    buf += ch;
  }
  flushCmd();
  return commands;
}

const PIP_SUGGESTION = "Use uv instead:\n\n  To install a package for a script: uv run --with PACKAGE python script.py\n  To add a dependency to the project: uv add PACKAGE";

export function registerUvGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash") return;
    const raw = String((event.input as { command?: string })?.command ?? "");
    if (!/p/i.test(raw)) return;
    for (const { cmd, args } of parseShellCommands(raw)) {
      if (cmd === "pip" || cmd === "pip3") return { block: true, reason: `pip is blocked. ${PIP_SUGGESTION}` };
      if (cmd === "poetry") return { block: true, reason: "poetry is blocked. Use uv instead of poetry (uv init, uv add, uv sync, uv run)" };
      if (cmd === "python" || cmd === "python3") {
        const lower = args.map((a) => a.toLowerCase());
        const reason = lower.some((a) => a === "pip" || a === "-mpip") ? `${cmd} -m pip is blocked. ${PIP_SUGGESTION}`
          : lower.some((a) => a === "venv" || a === "-mvenv") ? `${cmd} -m venv is blocked. Use uv instead:\n\n  To create a virtual environment: uv venv`
            : `${cmd} should be run via uv. Use: uv run python <args>`;
        return { block: true, reason };
      }
    }
  });
}

let jjInstalled: boolean | undefined;
const markerCaches = { ".git": new Map<string, boolean>(), ".jj": new Map<string, boolean>() };
function walkUpFor(cwd: string, marker: ".git" | ".jj"): boolean {
  const start = resolve(cwd), cache = markerCaches[marker];
  if (cache.get(start)) return true;
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(`${dir}/${marker}`)) { cache.set(start, true); return true; }
    if (dirname(dir) === dir) return false;
  }
}

export function registerJjHint(pi: ExtensionAPI): void {
  if (jjInstalled === undefined) { try { execSync("command -v jj", { stdio: "ignore" }); jjInstalled = true; } catch { jjInstalled = false; } }
  if (!jjInstalled) return;
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash") return;
    const command = String((event.input as { command?: string })?.command ?? "");
    if (!command.trim() || !/g/i.test(command) || !/i/i.test(command) || !/t/i.test(command) || !parseShellCommands(command).some((c) => c.cmd === "git")) return;
    const adopt = walkUpFor(ctx.cwd, ".git") && !walkUpFor(ctx.cwd, ".jj") ? "This repo is not a jj repo yet; adopt jj with `jj git init --colocate`, then prefer" : "Prefer";
    const note = `\n\n[${adopt} jj commands over git. Run \`jj --help\` for available commands.]`, needle = note.trim();
    const seen = ctx.sessionManager.buildContextEntries().some((e) => e.type === "message" && e.message.role === "toolResult" && e.message.content.some((p) => p.type === "text" && p.text.includes(needle)));
    if (seen) return;
    const last = event.content.findLastIndex((p) => p.type === "text");
    return { content: last < 0 ? [...event.content, { type: "text" as const, text: note.trimStart() }] : event.content.map((p, i) => i === last && p.type === "text" ? { ...p, text: p.text.trimEnd() + note } : p) };
  });
}
