import type {
  ExtensionAPI,
  ExtensionContext,
  KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  CustomEditor,
  DefaultPackageManager,
  getAgentDir,
  InteractiveMode,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { registerCodex } from "./codex.ts";
import { registerClaude } from "./claude.ts";
import { registerAntigravity } from "./antigravity.ts";
import { installTranscriptHistory } from "./full-transcript.ts";
import { registerUvGuard, registerJjHint } from "./guards.ts";
import { registerNotify } from "./notify.ts";
import { registerRenderPerf } from "./render-perf.ts";
import { registerClampedOutput } from "./clamped-output.ts";
import { installTranscriptDisplay } from "./transcript-display.ts";
import { paths as computerUsePaths } from "../../mcp/chatgpt-computer-use/paths.mjs";

function shortenPath(path: string): string {
  const parts = path.split(sep);
  return parts
    .map((part, i) => {
      if (!part || i === 0 || i === parts.length - 1) return part;
      return Array.from(part)[0] ?? part;
    })
    .join(sep);
}

function formatCwd(cwd: string): string {
  const home = homedir();
  const rel = relative(resolve(home), resolve(cwd));
  const inside = rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const display = inside ? (rel === "" ? "~" : `~${sep}${rel}`) : resolve(cwd);
  return shortenPath(display);
}

function formatTokens(n: number): string {
  if (n < 1_000) return n.toString();
  if (n < 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

function sanitize(text: string): string {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function remainingColor(remaining: number): "dim" | "warning" | "error" {
  if (remaining <= 25) return "error";
  if (remaining <= 50) return "warning";
  return "dim";
}

function formatSubscriptionStatus(
  text: string,
  fg: (color: "dim" | "warning" | "error", s: string) => string,
): string {
  const normalized = sanitize(text);
  if (!normalized) return "";
  let out = "";
  let last = 0;
  for (const match of normalized.matchAll(/(\d+(?:\.\d+)?)%/g)) {
    const idx = match.index ?? 0;
    const used = Number(match[1]);
    const remaining = Math.max(0, Math.min(100, Math.round(100 - used)));
    out += fg("dim", normalized.slice(last, idx));
    out += fg(remainingColor(remaining), `${remaining}%`);
    last = idx + match[0].length;
  }
  out += fg("dim", normalized.slice(last));
  return out;
}

function fitBorder(
  left: string,
  right: string,
  width: number,
  border: (s: string) => string,
): string {
  if (width <= 0) return "";
  if (width === 1) return border("─");
  let l = left;
  let r = right;
  const fixed = 4;
  const minGap = 3;
  while (fixed + visibleWidth(l) + visibleWidth(r) + minGap > width && visibleWidth(r) > 0) {
    r = truncateToWidth(r, Math.max(0, visibleWidth(r) - 1), "");
  }
  while (fixed + visibleWidth(l) + visibleWidth(r) + minGap > width && visibleWidth(l) > 0) {
    l = truncateToWidth(l, Math.max(0, visibleWidth(l) - 1), "");
  }
  const gap = Math.max(minGap, width - fixed - visibleWidth(l) - visibleWidth(r));
  return `${border("─").repeat(2)}${l}${border("─").repeat(gap)}${r}${border("─").repeat(2)}`;
}

interface CustomRuntimeState {
  activeTui?: TUI;
  envLocation?: string;
}

const PACKAGE_UPDATE_STATUS_KEY = "pi-custom-package-update";
const PACKAGE_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const PACKAGE_UPDATE_STALE_LOCK_MS = 60 * 1000;

type PackageUpdateCheck = () => Promise<unknown[]>;

let packageUpdateBannerSuppressed = false;
let packageUpdateBannerUsers = 0;
let packageUpdateCheckOriginal: PackageUpdateCheck | undefined;
let packageUpdateCheckPatched: PackageUpdateCheck | undefined;
let packageUpdateStarted = false;

interface PackageUpdateState {
  lastAttempt?: number;
}

function suppressPackageUpdateBanner(): void {
  packageUpdateBannerUsers++;
  if (packageUpdateBannerSuppressed) return;
  packageUpdateBannerSuppressed = true;
  const proto = DefaultPackageManager.prototype as {
    checkForAvailableUpdates?: PackageUpdateCheck;
  };
  if (typeof proto.checkForAvailableUpdates === "function") {
    packageUpdateCheckOriginal = proto.checkForAvailableUpdates;
    packageUpdateCheckPatched = async () => [];
    proto.checkForAvailableUpdates = packageUpdateCheckPatched;
  }
}

function restorePackageUpdateBanner(): void {
  packageUpdateBannerUsers = Math.max(0, packageUpdateBannerUsers - 1);
  if (packageUpdateBannerUsers > 0 || !packageUpdateBannerSuppressed) return;
  const proto = DefaultPackageManager.prototype as {
    checkForAvailableUpdates?: PackageUpdateCheck;
  };
  if (proto.checkForAvailableUpdates === packageUpdateCheckPatched && packageUpdateCheckOriginal) {
    proto.checkForAvailableUpdates = packageUpdateCheckOriginal;
  }
  packageUpdateCheckOriginal = undefined;
  packageUpdateCheckPatched = undefined;
  packageUpdateBannerSuppressed = false;
}

function getPackageUpdateCacheDir(): string {
  return join(getAgentDir(), "cache", "pi-custom");
}

function readPackageUpdateState(path: string): PackageUpdateState {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PackageUpdateState;
  } catch {
    return {};
  }
}

function writePackageUpdateState(path: string, state: PackageUpdateState): void {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

export function claimPackageUpdate(statePath: string, lockPath: string, now: number): boolean {
  const lock = () => { try { writeFileSync(lockPath, "", { flag: "wx" }); return true; } catch { return false; } };
  if (!lock()) {
    try {
      if (now - statSync(lockPath).mtimeMs < PACKAGE_UPDATE_STALE_LOCK_MS) return false;
    } catch {}
    rmSync(lockPath, { force: true });
    if (!lock()) return false;
  }
  try {
    const state = readPackageUpdateState(statePath);
    if (state.lastAttempt && now - state.lastAttempt < PACKAGE_UPDATE_INTERVAL_MS) return false;
    writePackageUpdateState(statePath, { ...state, lastAttempt: now });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(lockPath, { force: true });
  }
}

const PACKAGE_UPDATE_COMMANDS = [
  { command: "pi", args: ["update", "--extensions"] },
] as const;

// Skip `pi update --extensions` while any git package clone has work that its
// `git reset --hard` and `git clean -fdx` would lose: changes, untracked files,
// unpushed commits, or a jj repo (`.jj` is deleted) not at its remote's head.
export async function findDirtyGitPackages(gitRoot: string): Promise<string[]> {
  const dirty: string[] = [];
  const list = (dir: string) => readdir(dir).catch(() => [] as string[]);
  for (const host of await list(gitRoot)) {
    for (const owner of await list(join(gitRoot, host))) {
      for (const repo of await list(join(gitRoot, host, owner))) {
        const repoDir = join(gitRoot, host, owner, repo);
        if (!existsSync(join(repoDir, ".git"))) continue;
        const git = (...args: string[]) => new Promise<string | undefined>((resolveGit) => {
          execFile("git", ["-C", repoDir, ...args], { encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
            resolveGit(error ? undefined : stdout.trim());
          });
        });
        const status = await git("status", "--porcelain");
        if (status === undefined) continue;
        // Ignore the package-lock.json churn from pi's own dependency install.
        let unsafe = status.split("\n").some((line) => line.trim() && !line.endsWith("package-lock.json"))
          || !!(await git("rev-list", "-n1", "HEAD", "--not", "--remotes"));
        if (!unsafe && existsSync(join(repoDir, ".jj"))) {
          const remote = await git("ls-remote", "origin", "HEAD");
          unsafe = !remote || remote.split(/\s/)[0] !== await git("rev-parse", "HEAD");
        }
        if (unsafe) dirty.push(`${owner}/${repo}`);
      }
    }
  }
  return dirty;
}

function runUpdateCommand(command: string, args: readonly string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { cwd, env: process.env, stdio: "ignore" });
    child.on("error", () => resolve(-1));
    child.on("close", (code) => resolve(code ?? -1));
  });
}

function registerPackageAutoUpdate(pi: ExtensionAPI): void {
  suppressPackageUpdateBanner();

  pi.on("session_start", (event, ctx) => {
    if (event.reason !== "startup" || ctx.mode !== "tui") return;
    if (packageUpdateStarted || process.env.PI_OFFLINE) return;
    packageUpdateStarted = true;

    const cacheDir = getPackageUpdateCacheDir();
    mkdirSync(cacheDir, { recursive: true });
    const statePath = join(cacheDir, "package-update.json");
    const lockPath = join(cacheDir, "package-update.lock");
    if (!claimPackageUpdate(statePath, lockPath, Date.now())) return;
    // ctx becomes stale after session replacement/reload; UI updates are best-effort.
    const safeUi = (fn: () => void) => { try { fn(); } catch {} };
    safeUi(() => ctx.ui.setStatus(PACKAGE_UPDATE_STATUS_KEY, "pkg update…"));

    void (async () => {
      const dirty = await findDirtyGitPackages(join(getAgentDir(), "git"));
      if (dirty.length > 0) {
        safeUi(() => ctx.ui.notify(`pkg update: skipped pi update --extensions (local changes: ${dirty.join(", ")})`, "warning"));
      }
      const commands = dirty.length
        ? PACKAGE_UPDATE_COMMANDS.filter((update) => update.command !== "pi")
        : PACKAGE_UPDATE_COMMANDS;
      let code = 0;
      for (const update of commands) {
        code = await runUpdateCommand(update.command, update.args, ctx.cwd);
        if (code !== 0) break;
      }
      const statusText = code !== 0 ? "pkg update failed" : dirty.length ? "pkg updated (extensions skipped)" : "pkg updated";
      safeUi(() => ctx.ui.setStatus(PACKAGE_UPDATE_STATUS_KEY, statusText));
      setTimeout(() => safeUi(() => ctx.ui.setStatus(PACKAGE_UPDATE_STATUS_KEY, undefined)), 15_000).unref();
    })().catch(() => {
      safeUi(() => ctx.ui.setStatus(PACKAGE_UPDATE_STATUS_KEY, "pkg update failed"));
      setTimeout(() => safeUi(() => ctx.ui.setStatus(PACKAGE_UPDATE_STATUS_KEY, undefined)), 15_000).unref();
    });
  });

  pi.on("session_shutdown", () => {
    restorePackageUpdateBanner();
  });
}

export class TopBorderEditor extends CustomEditor {
  private statusIndicator: Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];
  private pi: ExtensionAPI;
  private ctx: ExtensionContext;
  private runtime: CustomRuntimeState;

  constructor(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    runtime: CustomRuntimeState,
    tui: TUI,
    theme: EditorTheme,
    kb: KeybindingsManager,
  ) {
    super(tui, theme, kb, { embedWorkingStatus: true });
    runtime.activeTui = tui;
    this.pi = pi;
    this.ctx = ctx;
    this.runtime = runtime;
  }

  setWorkingStatusIndicator(indicator: Parameters<CustomEditor["setWorkingStatusIndicator"]>[0]): void {
    this.statusIndicator = indicator;
    super.setWorkingStatusIndicator(indicator);
  }

  protected renderTopBorder(width: number, hiddenLineCount: number): string {
    if (hiddenLineCount > 0) return super.renderTopBorder(width, hiddenLineCount);
    if (width <= 0) return "";
    if (this.statusIndicator) {
      const status = this.statusIndicator.renderInBorder(width);
      const wraps = this.statusIndicator.render(width + 2).length > 2;
      if (!wraps && visibleWidth(status) + 9 <= width) return this.topBorder(width, ` ${status} `);
      const spinner = this.statusIndicator.renderSpinnerInBorder(width);
      const remaining = Math.max(0, width - visibleWidth(spinner));
      const prefix = Math.min(2, remaining);
      return this.borderColor("─".repeat(prefix)) + spinner + this.borderColor("─".repeat(remaining - prefix));
    }
    if (width < 7) return super.renderTopBorder(width, hiddenLineCount);
    return this.topBorder(width);
  }

  private topBorder(width: number, statusLeft?: string): string {
    const theme = this.ctx.ui.theme;
    const dim = (s: string) => theme.fg("dim", s);
    const border = (s: string) => this.borderColor(s);

    const location = this.runtime.envLocation ?? formatCwd(this.ctx.cwd);
    const sessionName = this.ctx.sessionManager.getSessionName();
    const locationStr = sessionName ? `${location} — ${sessionName}` : location;
    const left = statusLeft ?? ` ${dim(locationStr)} `;

    const model = this.ctx.model;
    const thinking = this.pi.getThinkingLevel();
    const parts: string[] = [];
    if (model) {
      const modelStr = thinking !== "off"
        ? `${model.provider}/${model.id}:${thinking}`
        : `${model.provider}/${model.id}`;
      parts.push(dim(modelStr));
    }
    const right = parts.length > 0 ? ` ${parts.join(dim(" · "))} ` : " ";

    return fitBorder(left, right, width, border);
  }
}

function registerEditor(pi: ExtensionAPI, runtime: CustomRuntimeState): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setEditorComponent(
      (tui, theme, kb) => new TopBorderEditor(pi, ctx, runtime, tui, theme, kb),
    );
  });

  pi.on("session_shutdown", () => {
    runtime.activeTui = undefined;
  });
}

export function registerFooter(pi: ExtensionAPI, runtime: CustomRuntimeState): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    ctx.ui.setFooter((tui, theme, footerData) => {
      const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());
      let cached: {
        manager: typeof ctx.sessionManager;
        sessionId: string;
        leafId: string | null;
        totalInput: number; totalOutput: number; totalCacheRead: number; totalCacheWrite: number; totalCost: number;
        latestCacheHitRate: number | undefined;
      } | undefined;
      let contextCache: {
        totals: typeof cached;
        model: typeof ctx.model;
        usage: ReturnType<typeof ctx.getContextUsage>;
      } | undefined;
      return {
        invalidate() {},
        dispose() { unsubscribeBranch(); },
        render(width: number): string[] {
          const statuses = footerData.getExtensionStatuses();

          const rawEnv = statuses.get("env");
          const newEnv = rawEnv ? sanitize(stripAnsi(rawEnv)).replace(/^(SSH|Docker):\s*/i, (_, kind) => `${kind.toLowerCase()}:`) : undefined;
          if (newEnv !== runtime.envLocation) { runtime.envLocation = newEnv; runtime.activeTui?.requestRender(); }

          const dim = (s: string) => theme.fg("dim", s);
          const manager = ctx.sessionManager;
          const sessionId = manager.getSessionId();
          const leafId = manager.getLeafId();
          // Entries are append-only and every append moves the leaf. Avoid copying/scanning on every frame.
          if (!cached || cached.manager !== manager || cached.sessionId !== sessionId || cached.leafId !== leafId) {
            let totalInput = 0, totalOutput = 0, totalCacheRead = 0, totalCacheWrite = 0, totalCost = 0;
            let latestCacheHitRate: number | undefined;
            for (const entry of manager.getEntries() as any[]) {
              const u = entry.type === "message"
                && (entry.message?.role === "assistant" || entry.message?.role === "toolResult")
                ? entry.message.usage
                : (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "usage")
                  ? entry.usage
                  : undefined;
              if (entry.type === "message" && entry.message?.role === "assistant") {
                const latest = u?.antigravity?.last ?? u;
                const promptTokens = (latest?.input ?? 0) + (latest?.cacheRead ?? 0) + (latest?.cacheWrite ?? 0);
                latestCacheHitRate = promptTokens > 0 ? ((latest?.cacheRead ?? 0) / promptTokens) * 100 : undefined;
              }
              const raw = u?.antigravity ? u.antigravity.raw : u;
              if (!raw) continue;
              totalInput += raw.input ?? 0;
              totalOutput += raw.output ?? 0;
              totalCacheRead += raw.cacheRead ?? 0;
              totalCacheWrite += raw.cacheWrite ?? 0;
              totalCost += u.cost?.total ?? 0;
            }
            cached = { manager, sessionId, leafId, totalInput, totalOutput, totalCacheRead, totalCacheWrite, totalCost, latestCacheHitRate };
          }
          const { totalInput, totalOutput, totalCacheRead, totalCacheWrite, totalCost, latestCacheHitRate } = cached;
          const model = ctx.model;
          const usingSubscription = model ? ctx.modelRegistry.isUsingOAuth(model) : false;

          const statParts: string[] = [];
          if (totalInput) statParts.push(`↑${formatTokens(totalInput)}`);
          if (totalOutput) statParts.push(`↓${formatTokens(totalOutput)}`);
          if (totalCacheRead) statParts.push(`R${formatTokens(totalCacheRead)}`);
          if (totalCacheWrite) statParts.push(`W${formatTokens(totalCacheWrite)}`);
          if (totalCost || usingSubscription) statParts.push(`$${totalCost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);

          if ((totalCacheRead || totalCacheWrite) && latestCacheHitRate !== undefined) statParts.push(`CH${latestCacheHitRate.toFixed(1)}%`);
          const branch = footerData.getGitBranch();
          if (branch) statParts.push(`(${sanitize(branch)})`);

          if (!contextCache || contextCache.totals !== cached || contextCache.model !== model) {
            contextCache = { totals: cached, model, usage: ctx.getContextUsage() };
          }
          const contextUsage = contextCache.usage;
          const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
          const pct = contextUsage?.percent ?? 0;
          const autoIndicator = (pi.getSettings().compaction?.enabled ?? true) ? " (auto)" : "";
          const ctxStr = (pct > 0 ? `${pct.toFixed(1)}%/${formatTokens(contextWindow)}` : `?/${formatTokens(contextWindow)}`) + autoIndicator;
          const styledCtx = pct > 90 ? theme.fg("error", ctxStr) : pct > 70 ? theme.fg("warning", ctxStr) : dim(ctxStr);
          const left = statParts.length > 0 ? dim(statParts.join(" ")) + " " + styledCtx : styledCtx;

          const fg = (color: "dim" | "warning" | "error", s: string) => theme.fg(color, s);
          const subUsage = statuses.get("sub-status:usage");
          const showSubscriptionStatus = model?.provider === "claude-code"
            || (usingSubscription && (model?.provider === "openai" || model?.provider === "openai-codex" || model?.provider === "anthropic"));
          const subStr = !showSubscriptionStatus ? ""
            : subUsage ? formatSubscriptionStatus(subUsage, fg) : "";
          const consumedStatuses = new Set(["env", "sub-status:usage"]);
          const extensionStatuses = [...statuses.entries()]
            .filter(([key, value]) => !consumedStatuses.has(key) && sanitize(value).length > 0)
            .map(([, value]) => dim(sanitize(value)));
          const right = [...extensionStatuses, subStr].filter(Boolean).join(dim(" · "));

          const lw = visibleWidth(left);
          const rw = visibleWidth(right);
          if (lw + rw + 1 <= width) return [left + " ".repeat(width - lw - rw) + right];
          const fittedLeft = truncateToWidth(left, width, dim("…"));
          return right ? [fittedLeft, truncateToWidth(right, width, dim("…"))] : [fittedLeft];
        },
      };
    });
  });
}

function registerTranscriptHistory(pi: ExtensionAPI): void {
  let restoreHistory: (() => void) | undefined;
  let restoreDisplay: (() => void) | undefined;

  pi.on("session_start", (_event, ctx) => {
    restoreDisplay?.();
    restoreDisplay = undefined;
    restoreHistory?.();
    restoreHistory = undefined;
    if (ctx.mode !== "tui") return;
    restoreHistory = installTranscriptHistory(
      InteractiveMode.prototype as unknown as Parameters<typeof installTranscriptHistory>[0],
    );
    restoreDisplay = installTranscriptDisplay(
      InteractiveMode.prototype as unknown as Parameters<typeof installTranscriptDisplay>[0],
      () => ctx.ui.theme,
    );
  });

  pi.on("session_shutdown", () => {
    restoreDisplay?.();
    restoreDisplay = undefined;
    restoreHistory?.();
    restoreHistory = undefined;
  });
}

// ctx.shutdown() runs the normal graceful-quit flow (deferred until idle,
// terminal restored), then an "exit" hook replaces the dying process via
// process.execve with `pi --session <current> [message]`. Same pid, so the
// shell keeps treating it as the foreground job and the new TUI takes over
// cleanly. Optional command text becomes pi's initial message after startup.
//
// Launch flags (--model, -e, ...) are not carried over; model and thinking
// level are restored from the session itself. If execve throws, pi just
// exits normally — resume manually with `pi -c`.

export function piOnPath(path = process.env.PATH ?? ""): string | undefined {
  for (const dir of path.split(":")) {
    const candidate = join(dir, "pi");
    try {
      // A directory named pi also passes X_OK.
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
}

function registerRestart(pi: ExtensionAPI): void {
  pi.registerCommand("restart", {
    description: "Restart pi, optionally sending a message after restart",
    handler: async (rawArgs, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/restart is only available in TUI mode", "error");
        return;
      }
      const continuation = rawArgs.trim();
      const sessionFile = ctx.sessionManager.getSessionFile();
      const command = piOnPath();
      const args = command ? [command] : [process.execPath, process.argv[1]];
      if (sessionFile) args.push("--session", sessionFile);
      if (continuation) args.push(continuation);
      const execve = process.execve;
      process.once("exit", () => {
        try {
          execve?.(args[0], args, process.env as Record<string, string>);
        } catch {
        }
      });
      const destination = sessionFile ? " into current session" : "";
      const nextStep = continuation ? " and continuing" : "";
      ctx.ui.notify(`Restarting${destination}${nextStep}...`, "info");
      ctx.shutdown();
    },
  });
}

export default async function piCustom(pi: ExtensionAPI) {
  if (existsSync(computerUsePaths().client)) pi.registerMcpServer("computer-use", {
    command: "/bin/sh",
    args: ["-c", 'exec node "${PI_CODING_AGENT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/pi}/mcp/chatgpt-computer-use/server.mjs"'],
    timeout: 130,
    exposure: "codemode",
    description: "Control macOS apps through official ChatGPT Computer Use",
  });
  if (existsSync("/opt/homebrew/bin/pinkyctl")) pi.registerMcpServer("pinky", {
    command: "/opt/homebrew/bin/pinkyctl",
    args: ["mcp"],
    exposure: "codemode",
    description: "Operate phones through Pinky with human approvals",
  });

  const runtime: CustomRuntimeState = {};
  registerTranscriptHistory(pi);
  registerRenderPerf(pi);

  registerPackageAutoUpdate(pi);
  registerEditor(pi, runtime);
  registerFooter(pi, runtime);
  registerCodex(pi);
  registerClaude(pi);
  registerAntigravity(pi);
  registerClampedOutput(pi);

  registerRestart(pi);
  registerNotify(pi);
  registerUvGuard(pi);
  registerJjHint(pi);
}
