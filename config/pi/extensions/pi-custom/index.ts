import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, CustomEditor, DefaultPackageManager, getAgentDir, InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { registerCodex } from "./codex.ts";
import { installTranscriptHistory } from "./full-transcript.ts";
import { registerUvGuard, registerJjHint } from "./guards.ts";
import { registerClampedOutput } from "./clamped-output.ts";
import { installTranscriptDisplay } from "./transcript-display.ts";
import { paths as computerUsePaths } from "../../mcp/chatgpt-computer-use/paths.mjs";

interface CustomRuntimeState { activeTui?: TUI; envLocation?: string; }
const sanitize = (s: string) => s.replace(/[\r\n\t]+/g, " ").replace(/ +/g, " ").trim();
const formatTokens = (n: number) => n < 1e3 ? String(n) : n < 1e4 ? `${(n / 1e3).toFixed(1)}k` : n < 1e6 ? `${Math.round(n / 1e3)}k` : n < 1e7 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e6)}M`;

let cachedCwd: { raw: string; home: string; out: string } | undefined;
function formatCwd(cwd: string): string {
  const home = homedir();
  if (cachedCwd?.raw === cwd && cachedCwd.home === home) return cachedCwd.out;
  const rel = relative(resolve(home), resolve(cwd));
  const display = rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? (rel ? `~${sep}${rel}` : "~") : resolve(cwd);
  const out = display.split(sep).map((p, i, a) => !p || i === 0 || i === a.length - 1 ? p : Array.from(p)[0] ?? p).join(sep);
  return (cachedCwd = { raw: cwd, home, out }).out;
}

function formatSubscriptionStatus(text: string, fg: (c: "dim" | "warning" | "error", s: string) => string): string {
  const norm = sanitize(text);
  if (!norm) return "";
  let out = "", last = 0;
  for (const m of norm.matchAll(/(\d+(?:\.\d+)?)%/g)) {
    const idx = m.index ?? 0, rem = Math.max(0, Math.min(100, Math.round(100 - Number(m[1]))));
    out += fg("dim", norm.slice(last, idx)) + fg(rem <= 25 ? "error" : rem <= 50 ? "warning" : "dim", `${rem}%`);
    last = idx + m[0].length;
  }
  return out + fg("dim", norm.slice(last));
}

function fitBorder(left: string, right: string, width: number, border: (s: string) => string): string {
  if (width <= 0) return "";
  if (width === 1) return border("─");
  const avail = Math.max(0, width - 7);
  let l = left, r = right, lw = visibleWidth(l), rw = visibleWidth(r);
  if (lw + rw > avail) {
    if (lw < avail) { r = truncateToWidth(r, avail - lw, ""); rw = visibleWidth(r); }
    else { r = ""; rw = 0; l = truncateToWidth(l, avail, ""); lw = visibleWidth(l); }
  }
  return `${border("─").repeat(2)}${l}${border("─").repeat(Math.max(3, width - 4 - lw - rw))}${r}${border("─").repeat(2)}`;
}

let bannerUsers = 0, packageUpdateStarted = false;
let bannerOriginal: (() => Promise<unknown[]>) | undefined, bannerPatched: (() => Promise<unknown[]>) | undefined;

export function claimPackageUpdate(statePath: string, lockPath: string, now: number): boolean {
  const lock = () => { try { writeFileSync(lockPath, "", { flag: "wx" }); return true; } catch { return false; } };
  if (!lock()) {
    try { if (now - statSync(lockPath).mtimeMs < 60_000) return false; } catch {}
    rmSync(lockPath, { force: true });
    if (!lock()) return false;
  }
  try {
    let state: { lastAttempt?: number } = {};
    if (existsSync(statePath)) try { state = JSON.parse(readFileSync(statePath, "utf8")); } catch {}
    if (state.lastAttempt && now - state.lastAttempt < 6 * 3600_000) return false;
    writeFileSync(statePath, `${JSON.stringify({ ...state, lastAttempt: now }, null, 2)}\n`);
    return true;
  } catch { return false; }
  finally { rmSync(lockPath, { force: true }); }
}

export async function findDirtyGitPackages(gitRoot: string): Promise<string[]> {
  const list = (d: string) => readdir(d).catch(() => [] as string[]), dirty: string[] = [];
  for (const h of await list(gitRoot)) for (const o of await list(join(gitRoot, h))) for (const r of await list(join(gitRoot, h, o))) {
    const dir = join(gitRoot, h, o, r); if (!existsSync(join(dir, ".git"))) continue;
    const git = (...args: string[]) => new Promise<string | undefined>((res) => execFile("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 30_000 }, (err, out) => res(err ? undefined : out.trim())));
    const status = await git("status", "--porcelain");
    if (status === undefined) continue;
    let unsafe = status.split("\n").some((l) => l.trim() && !l.endsWith("package-lock.json")) || !!(await git("rev-list", "-n1", "HEAD", "--not", "--remotes"));
    if (!unsafe && existsSync(join(dir, ".jj"))) { const remote = await git("ls-remote", "origin", "HEAD"); unsafe = !remote || remote.split(/\s/)[0] !== await git("rev-parse", "HEAD"); }
    if (unsafe) dirty.push(`${o}/${r}`);
  }
  return dirty;
}

/**
 * The HEAD of each git package clone and the version of each npm package, of the user's and the project's installs, to
 * tell an update that changed something.
 */
async function installedPackages(roots: string[]): Promise<string> {
  const seen: string[] = [], read = (file: string) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } };
  const head = (dir: string) => new Promise<string>((res) => execFile("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 30_000 }, (err, out) => res(err ? "" : out.trim())));
  const clones = async (dir: string): Promise<void> => {
    if (existsSync(join(dir, ".git"))) return void seen.push(`${dir}@${await head(dir)}`);
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) await clones(join(dir, entry.name));
  };
  for (const root of roots) {
    await clones(join(root, "git"));
    for (const name of Object.keys(read(join(root, "npm", "package.json"))?.dependencies ?? {})) seen.push(`${root}:${name}@${read(join(root, "npm", "node_modules", name, "package.json"))?.version ?? ""}`);
  }
  return seen.sort().join("\n");
}

const UPDATE_FAILED = "Extension update failed. Run `pi update --extensions` to see why.";
/** `pi update --extensions` unless a git package clone has local work; tells only of a change, a skip, or a failure. */
export async function updateExtensions(agentDir: string, cwd: string, notify: (text: string, level: "info" | "warning") => void, update: () => Promise<number>) {
  try {
    const dirty = await findDirtyGitPackages(join(agentDir, "git"));
    if (dirty.length) return notify(`Skipped extension updates (local changes in ${dirty.join(", ")})`, "warning");
    const roots = [agentDir, join(cwd, CONFIG_DIR_NAME)], before = await installedPackages(roots);
    if ((await update()) !== 0) return notify(UPDATE_FAILED, "warning");
    if ((await installedPackages(roots)) !== before) notify("Extensions updated. Run /restart to load them.", "info");
  } catch { notify(UPDATE_FAILED, "warning"); }
}

export class TopBorderEditor extends CustomEditor {
  private statusIndicator: Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];
  constructor(private pi: ExtensionAPI, private ctx: ExtensionContext, private runtime: CustomRuntimeState, tui: TUI, theme: EditorTheme, kb: KeybindingsManager) {
    super(tui, theme, kb, { embedWorkingStatus: true }); runtime.activeTui = tui;
  }
  setWorkingStatusIndicator(indicator: Parameters<CustomEditor["setWorkingStatusIndicator"]>[0]): void { this.statusIndicator = indicator; super.setWorkingStatusIndicator(indicator); }
  protected renderTopBorder(width: number, hiddenLineCount: number): string {
    if (hiddenLineCount > 0) return super.renderTopBorder(width, hiddenLineCount);
    if (width <= 0) return "";
    if (this.statusIndicator) {
      const status = this.statusIndicator.renderInBorder(width);
      if (this.statusIndicator.render(width + 2).length <= 2 && visibleWidth(status) + 9 <= width) return this.topBorder(width, ` ${status} `);
      const spinner = this.statusIndicator.renderSpinnerInBorder(width), rem = Math.max(0, width - visibleWidth(spinner)), pre = Math.min(2, rem);
      return this.borderColor("─".repeat(pre)) + spinner + this.borderColor("─".repeat(rem - pre));
    }
    return width < 7 ? super.renderTopBorder(width, hiddenLineCount) : this.topBorder(width);
  }
  private topBorder(width: number, statusLeft?: string): string {
    const dim = (s: string) => this.ctx.ui.theme.fg("dim", s), loc = this.runtime.envLocation ?? formatCwd(this.ctx.cwd);
    const name = this.ctx.sessionManager.getSessionName(), model = this.ctx.model, thinking = this.pi.getThinkingLevel();
    const left = statusLeft ?? ` ${dim(name ? `${loc} — ${name}` : loc)} `;
    const right = model ? ` ${dim(`${model.provider}/${model.id}${thinking !== "off" ? `:${thinking}` : ""}`)} ` : " ";
    return fitBorder(left, right, width, (s) => this.borderColor(s));
  }
}

export function registerFooter(pi: ExtensionAPI, runtime: CustomRuntimeState): void {
  const CONSUMED = new Set(["env", "sub-status:usage"]), SUB_PROVIDERS = new Set(["openai", "openai-codex", "anthropic"]);
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setFooter((tui, theme, footerData) => {
      const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());
      let cached: { manager: typeof ctx.sessionManager; sessionId: string; leafId: string | null; scanned: number; lastEntry: unknown; t: [number, number, number, number, number]; ch: number | undefined } | undefined;
      let contextCache: { totals: typeof cached; model: typeof ctx.model; usage: ReturnType<typeof ctx.getContextUsage> } | undefined;
      return {
        invalidate() {}, dispose() { unsubscribeBranch(); },
        render(width: number): string[] {
          const statuses = footerData.getExtensionStatuses(), rawEnv = statuses.get("env");
          const newEnv = rawEnv ? sanitize(rawEnv.replace(/\x1b\[[0-9;]*m/g, "")).replace(/^(SSH|Docker):\s*/i, (_, k) => `${k.toLowerCase()}:`) : undefined;
          if (newEnv !== runtime.envLocation) { runtime.envLocation = newEnv; runtime.activeTui?.requestRender(); }
          const dim = (s: string) => theme.fg("dim", s), manager = ctx.sessionManager, sessionId = manager.getSessionId(), leafId = manager.getLeafId();
          if (!cached || cached.manager !== manager || cached.sessionId !== sessionId || cached.leafId !== leafId) {
            const entries = manager.getEntries() as any[];
            const inc = cached && cached.manager === manager && cached.sessionId === sessionId && entries.length >= cached.scanned && (cached.scanned === 0 || entries[cached.scanned - 1] === cached.lastEntry);
            const t: [number, number, number, number, number] = inc ? [...cached!.t] : [0, 0, 0, 0, 0];
            let ch = inc ? cached!.ch : undefined;
            for (let i = inc ? cached!.scanned : 0; i < entries.length; i++) {
              const e = entries[i], u = e.type === "message" && (e.message?.role === "assistant" || e.message?.role === "toolResult") ? e.message.usage : (e.type === "compaction" || e.type === "branch_summary" || e.type === "usage") ? e.usage : undefined;
              if (e.type === "message" && e.message?.role === "assistant") { const latest = u?.antigravity?.last ?? u, pt = (latest?.input ?? 0) + (latest?.cacheRead ?? 0) + (latest?.cacheWrite ?? 0); ch = pt > 0 ? ((latest?.cacheRead ?? 0) / pt) * 100 : undefined; }
              const raw = u?.antigravity ? u.antigravity.raw : u;
              if (raw) { t[0] += raw.input ?? 0; t[1] += raw.output ?? 0; t[2] += raw.cacheRead ?? 0; t[3] += raw.cacheWrite ?? 0; t[4] += u.cost?.total ?? 0; }
            }
            cached = { manager, sessionId, leafId, scanned: entries.length, lastEntry: entries.at(-1), t, ch };
          }
          const [inp, out, cr, cw, cost] = cached.t, model = ctx.model, usingSub = model ? ctx.modelRegistry.isUsingOAuth(model) : false, branch = footerData.getGitBranch();
          const stats = [inp && `↑${formatTokens(inp)}`, out && `↓${formatTokens(out)}`, cr && `R${formatTokens(cr)}`, cw && `W${formatTokens(cw)}`, (cost || usingSub) && `$${cost.toFixed(3)}${usingSub ? " (sub)" : ""}`, (cr || cw) && cached.ch !== undefined && `CH${cached.ch.toFixed(1)}%`, branch && `(${sanitize(branch)})`].filter(Boolean) as string[];
          if (!contextCache || contextCache.totals !== cached || contextCache.model !== model) contextCache = { totals: cached, model, usage: ctx.getContextUsage() };
          const cu = contextCache.usage, win = cu?.contextWindow ?? model?.contextWindow ?? 0, pct = cu?.percent ?? 0;
          const styledCtx = theme.fg(pct > 90 ? "error" : pct > 70 ? "warning" : "dim", `${pct > 0 ? `${pct.toFixed(1)}%` : "?"}/${formatTokens(win)}${(pi.getSettings().compaction?.enabled ?? true) ? " (auto)" : ""}`);
          const left = stats.length ? `${dim(stats.join(" "))} ${styledCtx}` : styledCtx, subUsage = statuses.get("sub-status:usage");
          const showSub = model?.provider === "claude-code" || (usingSub && !!model && SUB_PROVIDERS.has(model.provider));
          const right = [...[...statuses.entries()].filter(([k, v]) => !CONSUMED.has(k) && sanitize(v).length > 0).map(([, v]) => dim(sanitize(v))), showSub && subUsage ? formatSubscriptionStatus(subUsage, (c, s) => theme.fg(c, s)) : ""].filter(Boolean).join(dim(" · "));
          const lw = visibleWidth(left), rw = visibleWidth(right);
          if (lw + rw + 1 <= width) return [left + " ".repeat(width - lw - rw) + right];
          const fittedLeft = truncateToWidth(left, width, dim("…"));
          return right ? [fittedLeft, truncateToWidth(right, width, dim("…"))] : [fittedLeft];
        },
      };
    });
  });
}

export function piOnPath(path = process.env.PATH ?? ""): string | undefined {
  for (const dir of path.split(":")) { const c = join(dir, "pi"); try { if (statSync(c).isFile()) { accessSync(c, constants.X_OK); return c; } } catch {} }
}

export default async function piCustom(pi: ExtensionAPI) {
  if (existsSync(computerUsePaths().client)) pi.registerMcpServer("computer-use", { command: "/bin/sh", args: ["-c", 'exec node "${PI_CODING_AGENT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/pi}/mcp/chatgpt-computer-use/server.mjs"'], timeout: 130, exposure: "codemode", description: "Control macOS apps through official ChatGPT Computer Use" });
  if (existsSync("/opt/homebrew/bin/pinkyctl")) pi.registerMcpServer("pinky", { command: "/opt/homebrew/bin/pinkyctl", args: ["mcp"], exposure: "codemode", description: "Operate phones through Pinky with human approvals" });

  const runtime: CustomRuntimeState = {}, pkgProto = DefaultPackageManager.prototype as { checkForAvailableUpdates?: () => Promise<unknown[]> };
  if (++bannerUsers === 1 && typeof pkgProto.checkForAvailableUpdates === "function") { bannerOriginal = pkgProto.checkForAvailableUpdates; pkgProto.checkForAvailableUpdates = bannerPatched = async () => []; }

  let restoreHistory: (() => void) | undefined, restoreDisplay: (() => void) | undefined;
  const teardownUi = () => { restoreDisplay?.(); restoreHistory?.(); restoreDisplay = restoreHistory = runtime.activeTui = undefined; };

  pi.on("session_start", (event, ctx) => {
    teardownUi(); if (ctx.mode !== "tui") return;
    const proto = InteractiveMode.prototype as unknown as Parameters<typeof installTranscriptHistory>[0] & Parameters<typeof installTranscriptDisplay>[0];
    restoreHistory = installTranscriptHistory(proto); restoreDisplay = installTranscriptDisplay(proto, () => ctx.ui.theme);
    ctx.ui.setEditorComponent((tui, theme, kb) => new TopBorderEditor(pi, ctx, runtime, tui, theme, kb));
    if (event.reason === "startup" && !packageUpdateStarted && !process.env.PI_OFFLINE) {
      packageUpdateStarted = true; const cacheDir = join(getAgentDir(), "cache", "pi-custom"); mkdirSync(cacheDir, { recursive: true });
      if (claimPackageUpdate(join(cacheDir, "package-update.json"), join(cacheDir, "package-update.lock"), Date.now())) {
        void updateExtensions(getAgentDir(), ctx.cwd, (text, level) => { try { ctx.ui.notify(text, level); } catch {} },
          () => new Promise<number>((res) => { const c = spawn("pi", ["update", "--extensions"], { cwd: ctx.cwd, env: process.env, stdio: "ignore" }); c.on("error", () => res(-1)); c.on("close", (n) => res(n ?? -1)); }));
      }
    }
  });
  pi.on("session_shutdown", () => {
    teardownUi();
    if (bannerUsers > 0 && --bannerUsers === 0) { if (pkgProto.checkForAvailableUpdates === bannerPatched && bannerOriginal) pkgProto.checkForAvailableUpdates = bannerOriginal; bannerOriginal = bannerPatched = undefined; }
  });
  registerFooter(pi, runtime); registerCodex(pi); registerClampedOutput(pi);
  pi.registerCommand("restart", {
    description: "Restart pi, optionally sending a message after restart",
    handler: async (rawArgs, ctx) => {
      if (ctx.mode !== "tui") { ctx.ui.notify("/restart requires interactive mode.", "error"); return; }
      const cont = rawArgs.trim(), file = ctx.sessionManager.getSessionFile(), cmd = piOnPath(), execve = process.execve;
      const args = [...(cmd ? [cmd] : [process.execPath, process.argv[1]]), ...(file ? ["--session", file] : []), ...(cont ? [cont] : [])];
      process.once("exit", () => { try { execve?.(args[0], args, process.env as Record<string, string>); } catch {} });
      ctx.ui.notify(`Restarting${file ? " into current session" : ""}${cont ? " and continuing" : ""}...`, "info"); ctx.shutdown();
    },
  });
  pi.on("agent_settled", (event, ctx) => {
    if (ctx.mode !== "tui" || event.aborted) return;
    if (process.env.WT_SESSION) {
      const ns = "Windows.UI.Notifications";
      execFile("powershell.exe", ["-NoProfile", "-Command", `[${ns}.ToastNotificationManager, ${ns}, ContentType = WindowsRuntime] > $null; $xml = [${ns}.ToastNotificationManager]::GetTemplateContent([${ns}.ToastTemplateType]::ToastText01); $xml.GetElementsByTagName('text')[0].AppendChild($xml.CreateTextNode('Ready for input')) > $null; [${ns}.ToastNotificationManager]::CreateToastNotifier('Pi').Show([${ns}.ToastNotification]::new($xml))`]);
    } else process.stdout.write(process.env.KITTY_WINDOW_ID ? "\x1b]99;i=1:d=0;Pi\x1b\\\x1b]99;i=1:p=body;Ready for input\x1b\\" : "\x1b]777;notify;Pi;Ready for input\x07");
  });
  registerUvGuard(pi); registerJjHint(pi);
}
