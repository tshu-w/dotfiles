#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(SCRIPT_DIR, "..");
const PI_CONFIG_DIR = resolve(SKILL_DIR, "../../..");
const PI_CUSTOM_DIR = join(PI_CONFIG_DIR, "extensions", "pi-custom");
const FIXTURES_DIR = join(SCRIPT_DIR, "fixtures");
const OFFLINE_PROVIDER = join(FIXTURES_DIR, "offline-provider.ts");
const FAKE_AGY_ACP = join(FIXTURES_DIR, "fake-agy-acp.mjs");

const SCRATCH_PREFIX = "/tmp/verify-pi-custom-";
const EVIDENCE_ROOT = "/tmp/verify-pi-custom-evidence";

function fail(message, code = 1) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { _: [], env: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) {
      opts._.push(a);
      continue;
    }
    const key = a.slice(2);
    if (key === "env") {
      opts.env.push(rest[++i]);
    } else if (["with-offline-provider", "conflict-agent-md", "no-session", "json", "child-check"].includes(key)) {
      opts[key] = true;
    } else {
      opts[key] = rest[++i];
    }
  }
  return { cmd, opts };
}

function sanitizeRunId(raw) {
  const id = raw || `${Date.now().toString(36)}-${process.pid}`;
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) fail(`invalid --run-id: ${id}`);
  return id;
}

function runPaths(runId) {
  const scratchDir = `${SCRATCH_PREFIX}${runId}`;
  const evidenceDir = join(EVIDENCE_ROOT, runId);
  return {
    runId,
    scratchDir,
    evidenceDir,
    runFile: join(scratchDir, "run.json"),
    pidsFile: join(scratchDir, "pids.log"),
    agentDir: join(scratchDir, "agent"),
    sessionsDir: join(scratchDir, "sessions"),
    homeDir: join(scratchDir, "home"),
    tmpDir: join(scratchDir, "tmp"),
    configDir: join(scratchDir, "config"),
    dataDir: join(scratchDir, "data"),
    stateDir: join(scratchDir, "state"),
    cacheDir: join(scratchDir, "cache"),
    claudeDir: join(scratchDir, "claude"),
    geminiDir: join(scratchDir, "gemini"),
    workDir: join(scratchDir, "work"),
  };
}

function loadRun(runId) {
  const p = runPaths(runId);
  if (!existsSync(p.runFile)) fail(`run not initialized: ${p.runFile} (run launch first)`);
  return { paths: p, meta: JSON.parse(readFileSync(p.runFile, "utf8")) };
}

function buildIsolatedEnv(p, extra = {}) {
  return {
    PATH: process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    HOME: p.homeDir,
    TMPDIR: p.tmpDir,
    XDG_CONFIG_HOME: p.configDir,
    XDG_DATA_HOME: p.dataDir,
    XDG_STATE_HOME: p.stateDir,
    XDG_CACHE_HOME: p.cacheDir,
    PI_CODING_AGENT_DIR: p.agentDir,
    CLAUDE_CONFIG_DIR: p.claudeDir,
    GEMINI_HOME: p.geminiDir,
    PI_OFFLINE: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    ...extra,
  };
}

function parseEnvList(list) {
  const out = {};
  for (const item of list) {
    const eq = item.indexOf("=");
    if (eq <= 0) fail(`invalid --env entry (expected KEY=VALUE): ${item}`);
    out[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return out;
}

function recordPid(p, pid, label) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  appendFileSync(p.pidsFile, `${JSON.stringify({ pid, label, ts: new Date().toISOString() })}\n`);
}

function piExtensions({ withOfflineProvider = false } = {}) {
  const exts = [
    join(PI_CUSTOM_DIR, "index.ts"),
    join(PI_CUSTOM_DIR, "title-status.ts"),
    join(PI_CUSTOM_DIR, "questionnaire.ts"),
  ];
  if (withOfflineProvider) exts.push(OFFLINE_PROVIDER);
  return exts;
}

function writeEvidence(evidenceDir, featureId, files) {
  const dir = join(evidenceDir, featureId);
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const value = typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`;
    writeFileSync(join(dir, name), value);
  }
  return dir;
}

async function runRpcSession({ p, piBin, cwd, extraArgs = [], extraEnv = {}, commands = [], withOfflineProvider = false, timeoutMs = 25000 }) {
  const args = [
    "--mode", "rpc",
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-mcp", "--offline",
    ...piExtensions({ withOfflineProvider }).flatMap((e) => ["-e", e]),
    ...extraArgs,
  ];
  const env = buildIsolatedEnv(p, extraEnv);
  const child = spawn(piBin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  recordPid(p, child.pid, "rpc");

  let stdoutRaw = "";
  let stderrRaw = "";
  const events = [];
  const waiters = [];

  const notifyWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w.predicate(events)) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve();
      }
    }
  };

  const waitFor = (predicate, ms = timeoutMs, label = "event") => {
    if (predicate(events)) return Promise.resolve();
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        rejectPromise(new Error(`Timed out waiting for ${label} (${ms}ms)`));
      }, ms);
      const entry = { predicate, resolve: resolvePromise, reject: rejectPromise, timer };
      waiters.push(entry);
    });
  };

  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    stdoutRaw += `${line}\n`;
    if (line.startsWith("{")) {
      try {
        events.push(JSON.parse(line));
        notifyWaiters();
      } catch {}
    }
  });
  child.stderr.on("data", (chunk) => {
    stderrRaw += String(chunk);
  });

  const exited = new Promise((resolvePromise) => {
    child.once("close", (code, signal) => resolvePromise({ code, signal }));
  });

  let runError = null;
  try {
    for (let idx = 0; idx < commands.length; idx++) {
      const cmd = { ...commands[idx] };
      const id = cmd.id || `cmd-${idx + 1}`;
      const awaitAgentEnd = cmd.awaitAgentEnd;
      delete cmd.awaitAgentEnd;
      cmd.id = id;
      const beforeAgentEnds = events.filter((e) => e.type === "agent_end").length;
      child.stdin.write(`${JSON.stringify(cmd)}\n`);
      await waitFor((ev) => ev.some((e) => e.type === "response" && e.id === id), timeoutMs, `response ${id}`);
      const resp = events.find((e) => e.type === "response" && e.id === id);
      const isPrompt = cmd.type === "prompt";
      const isSlash = isPrompt && typeof cmd.message === "string" && cmd.message.trim().startsWith("/");
      const shouldWaitEnd = awaitAgentEnd !== undefined ? awaitAgentEnd : isPrompt && resp?.success && !isSlash;
      if (shouldWaitEnd) {
        await waitFor((ev) => ev.filter((e) => e.type === "agent_end").length > beforeAgentEnds, timeoutMs, `agent_end after ${id}`);
      } else if (isSlash) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  } catch (err) {
    runError = err instanceof Error ? err.message : String(err);
  } finally {
    child.stdin.end();
    const race = await Promise.race([
      exited,
      new Promise((r) => setTimeout(() => r(null), 3000)),
    ]);
    if (race === null && child.pid && child.pid > 1 && child.exitCode === null && child.signalCode === null) {
      try { process.kill(child.pid, "SIGTERM"); } catch {}
    }
    const status = await exited;
    rl.close();
    return {
      command: [piBin, ...args],
      cwd,
      pid: child.pid,
      exitCode: status.code,
      signal: status.signal,
      error: runError,
      events,
      stdout: stdoutRaw,
      stderr: stderrRaw,
    };
  }
}

async function cmdLaunch(opts) {
  const runId = sanitizeRunId(opts["run-id"]);
  const p = runPaths(runId);

  const piBin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
  const piVersion = execFileSync(piBin, ["--version"], { encoding: "utf8" }).trim();

  // Verify TypeScript build before provisioning.
  execFileSync("npm", ["--prefix", PI_CONFIG_DIR, "run", "typecheck"], { stdio: "pipe", encoding: "utf8" });

  for (const dir of [
    p.scratchDir, p.evidenceDir, p.agentDir, p.sessionsDir, p.homeDir, p.tmpDir,
    p.configDir, p.dataDir, p.stateDir, p.cacheDir, p.claudeDir, p.geminiDir,
    join(p.workDir, "git-only"), join(p.workDir, "jj-repo"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  writeFileSync(join(p.agentDir, "settings.json"), `${JSON.stringify({
    packages: [],
    checkForUpdates: false,
    quietStartup: true,
    tuiMode: "fullscreen",
  }, null, 2)}\n`);

  // Seed offline Antigravity model catalog entry so --offline hydrates antigravity/gemini-4-neon.
  writeFileSync(join(p.agentDir, "models-store.json"), `${JSON.stringify({
    antigravity: {
      models: [
        {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          reasoning: true,
          input: ["text", "image"],
          thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
          compat: { supportsMidConvoSystemMessages: false },
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 512000,
          maxTokens: 65536,
          api: "antigravity",
          provider: "antigravity",
          baseUrl: "https://cloudcode-pa.googleapis.com",
        },
      ],
      checkedAt: Date.now(),
    },
  }, null, 2)}\n`);

  // Seed scratch git-only repo and colocated jj repo for uv/jj guard verification.
  const gitEnv = buildIsolatedEnv(p);
  execFileSync("git", ["init", "-q"], { cwd: join(p.workDir, "git-only"), env: gitEnv });
  writeFileSync(join(p.workDir, "git-only", "README.md"), "git-only fixture\n");
  execFileSync("git", ["init", "-q"], { cwd: join(p.workDir, "jj-repo"), env: gitEnv });
  let jjSeeded = false;
  try {
    execFileSync("jj", ["git", "init", "--colocate"], { cwd: join(p.workDir, "jj-repo"), env: gitEnv, stdio: "pipe" });
    jjSeeded = true;
  } catch {}

  let gitHead = "unknown";
  try {
    gitHead = execFileSync("git", ["-C", PI_CONFIG_DIR, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {}

  const meta = {
    runId,
    createdAt: new Date().toISOString(),
    piBin,
    piVersion,
    piConfigDir: PI_CONFIG_DIR,
    piCustomDir: PI_CUSTOM_DIR,
    gitHead,
    jjSeeded,
    scratchDir: p.scratchDir,
    evidenceDir: p.evidenceDir,
  };
  writeFileSync(p.runFile, `${JSON.stringify(meta, null, 2)}\n`);

  // Readiness check: load pi-custom in isolated RPC and verify providers + /restart.
  const probe = await runRpcSession({
    p,
    piBin,
    cwd: p.workDir,
    extraArgs: ["--no-session"],
    withOfflineProvider: true,
    commands: [
      { id: "state", type: "get_state" },
      { id: "commands", type: "get_commands" },
      { id: "models", type: "get_available_models" },
    ],
  });
  const extErrors = probe.events.filter((e) => e.type === "extension_error");
  const modelsResp = probe.events.find((e) => e.id === "models");
  const cmdsResp = probe.events.find((e) => e.id === "commands");
  const providers = [...new Set((modelsResp?.data?.models ?? []).map((m) => m.provider))];
  const hasRestart = (cmdsResp?.data?.commands ?? []).some((c) => c.name === "restart");
  if (probe.error || extErrors.length || !providers.includes("claude-code") || !providers.includes("antigravity") || !hasRestart) {
    fail(`launch readiness failed: error=${probe.error} extErrors=${JSON.stringify(extErrors)} providers=${JSON.stringify(providers)} hasRestart=${hasRestart}`);
  }

  console.log(JSON.stringify({
    status: "ready",
    runId,
    piBin,
    piVersion,
    gitHead,
    scratchDir: p.scratchDir,
    evidenceDir: p.evidenceDir,
    providers,
    hasRestart,
    jjSeeded,
  }, null, 2));
}

async function cmdDoctor(opts) {
  const runId = sanitizeRunId(opts["run-id"]);
  const { paths: p, meta } = loadRun(runId);
  const realHome = realpathSync(homedir());
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  const currentVersion = existsSync(meta.piBin) ? execFileSync(meta.piBin, ["--version"], { encoding: "utf8" }).trim() : null;
  check("pi_binary", currentVersion === meta.piVersion, { expected: meta.piVersion, actual: currentVersion });
  check("pi_custom_files", ["index.ts", "title-status.ts", "questionnaire.ts"].every((f) => existsSync(join(PI_CUSTOM_DIR, f))), PI_CUSTOM_DIR);
  check("scratch_outside_home", !realpathSync(p.scratchDir).startsWith(`${realHome}/`), p.scratchDir);
  check("evidence_outside_scratch", existsSync(p.evidenceDir) && !realpathSync(p.evidenceDir).startsWith(`${realpathSync(p.scratchDir)}/`), p.evidenceDir);

  const isoEnv = buildIsolatedEnv(p);
  const leaked = Object.keys(isoEnv).filter((k) => /^PI_AGENTS_|KEY|TOKEN|SECRET|PASSWORD/.test(k));
  check("isolated_env_clean", leaked.length === 0, { leaked });

  const probe = await runRpcSession({
    p,
    piBin: meta.piBin,
    cwd: p.workDir,
    extraArgs: ["--no-session"],
    withOfflineProvider: true,
    commands: [
      { id: "state", type: "get_state" },
      { id: "commands", type: "get_commands" },
      { id: "models", type: "get_available_models" },
    ],
  });
  const extErrors = probe.events.filter((e) => e.type === "extension_error");
  const providers = [...new Set((probe.events.find((e) => e.id === "models")?.data?.models ?? []).map((m) => m.provider))];
  const commands = (probe.events.find((e) => e.id === "commands")?.data?.commands ?? []).map((c) => c.name);
  check("rpc_extension_load", !probe.error && extErrors.length === 0 && probe.exitCode === 0, { exitCode: probe.exitCode, extErrors });
  check("providers_registered", providers.includes("claude-code") && providers.includes("antigravity"), { providers });
  check("restart_command", commands.includes("restart"), { commands });

  const healthy = checks.every((c) => c.ok);
  console.log(JSON.stringify({ healthy, runId, scratchDir: p.scratchDir, evidenceDir: p.evidenceDir, checks }, null, 2));
  if (!healthy) process.exit(1);
}

async function cmdRpc(opts) {
  const runId = sanitizeRunId(opts["run-id"]);
  const feature = opts.feature || "rpc";
  const { paths: p, meta } = loadRun(runId);
  const cwd = opts.cwd ? resolve(p.workDir, opts.cwd) : p.workDir;
  const commands = opts["commands-json"] ? JSON.parse(opts["commands-json"]) : [{ id: "state", type: "get_state" }];
  const extraArgs = [];
  if (opts.session) extraArgs.push("--session", join(p.sessionsDir, `${opts.session}.jsonl`));
  else extraArgs.push("--no-session");
  if (opts.provider) extraArgs.push("--provider", opts.provider);
  if (opts.model) extraArgs.push("--model", opts.model);
  if (opts.name) extraArgs.push("--name", opts.name);

  const extraEnv = parseEnvList(opts.env);
  if (opts["child-check"]) {
    extraEnv.VERIFY_CHILD_SESSION_MARKER = join(p.evidenceDir, feature, "child-session.json");
    extraEnv.VERIFY_PI_CUSTOM_PATH = join(PI_CUSTOM_DIR, "index.ts");
    mkdirSync(join(p.evidenceDir, feature), { recursive: true });
  }

  const res = await runRpcSession({
    p,
    piBin: meta.piBin,
    cwd,
    extraArgs,
    extraEnv,
    commands,
    withOfflineProvider: Boolean(opts["with-offline-provider"]),
    timeoutMs: Number(opts["timeout-ms"] || 25000),
  });

  const artifactPrefix = opts.label ? `${opts.label}-` : "";
  const dir = writeEvidence(p.evidenceDir, feature, {
    [`${artifactPrefix}result.json`]: {
      feature,
      runId,
      command: res.command,
      cwd: res.cwd,
      exitCode: res.exitCode,
      signal: res.signal,
      error: res.error,
      commandsSent: commands,
      eventCount: res.events.length,
      responses: res.events.filter((e) => e.type === "response"),
      extensionErrors: res.events.filter((e) => e.type === "extension_error"),
      uiRequests: res.events.filter((e) => e.type === "extension_ui_request"),
      toolUpdates: res.events.filter((e) => e.type === "tool_execution_start" || e.type === "tool_execution_end"),
      messagesEnd: res.events.filter((e) => e.type === "message_end"),
    },
    [`${artifactPrefix}stdout.jsonl`]: res.stdout,
    [`${artifactPrefix}stderr.log`]: res.stderr,
  });

  console.log(JSON.stringify({
    feature,
    evidenceDir: dir,
    exitCode: res.exitCode,
    error: res.error,
    responses: res.events.filter((e) => e.type === "response").map((r) => ({ id: r.id, command: r.command, success: r.success })),
    extensionErrors: res.events.filter((e) => e.type === "extension_error").length,
  }, null, 2));
  if (res.error || res.exitCode !== 0) process.exit(1);
}

function cmdSeedCompactedSession(opts) {
  const runId = sanitizeRunId(opts["run-id"]);
  const sessionName = opts.session || "compacted-tui";
  const { paths: p } = loadRun(runId);
  const file = join(p.sessionsDir, `${sessionName}.jsonl`);
  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const entries = [
    { type: "session", version: 3, id: `verify-${sessionName}`, timestamp: iso(-60000), cwd: p.workDir },
    {
      type: "message", id: "e-pre-u1", parentId: null, timestamp: iso(-50000),
      message: { role: "user", content: "PRE_COMPACTION_MARKER: older history message", timestamp: now - 50000 },
    },
    {
      type: "message", id: "e-pre-a1", parentId: "e-pre-u1", timestamp: iso(-45000),
      message: {
        role: "assistant", content: [{ type: "text", text: "PRE_COMPACTION_REPLY: archived reply" }],
        api: "verify-offline", provider: "verify-offline", model: "stub", stopReason: "stop", timestamp: now - 45000,
        usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 35, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
    },
    {
      type: "compaction", id: "e-comp-1", parentId: "e-pre-a1", timestamp: iso(-30000),
      summary: "Compacted earlier verification turn.", firstKeptEntryId: "e-post-u1", tokensBefore: 1200,
    },
    {
      type: "message", id: "e-post-u1", parentId: "e-comp-1", timestamp: iso(-20000),
      message: { role: "user", content: "Run diagnostic bash command", timestamp: now - 20000 },
    },
    {
      type: "message", id: "e-post-a1", parentId: "e-post-u1", timestamp: iso(-18000),
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "HIDDEN_THINKING_TEXT" },
          { type: "toolCall", id: "call-tui-1", name: "bash", arguments: { command: "echo SECRET_CMD_MARKER" } },
        ],
        api: "verify-offline", provider: "verify-offline", model: "stub", stopReason: "toolUse", timestamp: now - 18000,
        usage: { input: 40, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 70, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
    },
    {
      type: "message", id: "e-post-tr1", parentId: "e-post-a1", timestamp: iso(-16000),
      message: {
        role: "toolResult", toolCallId: "call-tui-1", toolName: "bash",
        content: [{ type: "text", text: Array.from({ length: 18 }, (_, i) => `TOOL_LINE_${i + 1}`).join("\n") }],
        isError: false, timestamp: now - 16000,
      },
    },
    {
      type: "message", id: "e-post-a2", parentId: "e-post-tr1", timestamp: iso(-10000),
      message: {
        role: "assistant", content: [{ type: "text", text: "FINAL_ASSISTANT_SUMMARY: diagnostic complete" }],
        api: "verify-offline", provider: "verify-offline", model: "stub", stopReason: "stop", timestamp: now - 10000,
        usage: { input: 60, output: 25, cacheRead: 30, cacheWrite: 0, totalTokens: 115, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
    },
  ];
  writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  console.log(JSON.stringify({ sessionFile: file, entries: entries.length }, null, 2));
}

function cmdTui(opts) {
  const runId = sanitizeRunId(opts["run-id"]);
  const feature = opts.feature || "transcript-rendering";
  const { paths: p, meta } = loadRun(runId);
  const cols = Number(opts.cols || 110);
  const rows = Number(opts.rows || 32);
  const steps = opts["steps-json"]
    ? JSON.parse(opts["steps-json"])
    : [
        { type: "wait", ms: 2000 },
        { type: "snap", label: "initial" },
        { type: "key", key: "ctrl+c" },
        { type: "wait", ms: 150 },
        { type: "key", key: "ctrl+c" },
      ];

  const piArgs = [
    meta.piBin,
    "--tui-mode", "fullscreen",
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-mcp", "--offline",
    ...piExtensions({ withOfflineProvider: Boolean(opts["with-offline-provider"]) }).flatMap((e) => ["-e", e]),
  ];
  if (opts.session) piArgs.push("--session", join(p.sessionsDir, `${opts.session}.jsonl`));
  else piArgs.push("--no-session");
  if (opts.provider) piArgs.push("--provider", opts.provider);
  if (opts.model) piArgs.push("--model", opts.model);
  if (opts.name) piArgs.push("--name", opts.name);

  const outFile = join(p.tmpDir, `tui-${Date.now()}.json`);
  const py = `
import fcntl, json, os, pty, select, signal, struct, sys, termios, time

cfg = json.loads(sys.argv[1])
rows, cols = cfg["rows"], cfg["cols"]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cfg["argv"][0], cfg["argv"])

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
KEYMAP = {
    "ctrl+o": b"\\x0f",
    "ctrl+c": b"\\x03",
    "enter": b"\\r",
    "esc": b"\\x1b",
    "up": b"\\x1b[A",
    "down": b"\\x1b[B",
    "pgup": b"\\x1b[5~",
    "pgdn": b"\\x1b[6~",
    "home": b"\\x1b[H",
}

raw = bytearray()
snaps = {}
cursor = 0

def drain(duration):
    deadline = time.time() + duration
    while time.time() < deadline:
        rem = max(0.01, min(0.08, deadline - time.time()))
        r, _, _ = select.select([fd], [], [], rem)
        if not r:
            continue
        try:
            chunk = os.read(fd, 16384)
            if not chunk:
                break
            raw.extend(chunk)
        except OSError:
            break

for step in cfg["steps"]:
    t = step["type"]
    if t == "wait":
        drain(step.get("ms", 300) / 1000.0)
    elif t == "key":
        k = KEYMAP[step["key"]]
        os.write(fd, k)
    elif t == "text":
        os.write(fd, step["text"].encode("utf-8"))
    elif t == "snap":
        drain(0.15)
        snaps[step["label"]] = bytes(raw[cursor:]).decode("utf-8", errors="replace")
        cursor = len(raw)

drain(0.4)
exit_code = None
try:
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        exit_code = os.waitstatus_to_exitcode(status)
    else:
        os.kill(pid, signal.SIGTERM)
        _, status = os.waitpid(pid, 0)
        exit_code = os.waitstatus_to_exitcode(status)
except ChildProcessError:
    pass
except ProcessLookupError:
    pass

with open(cfg["outFile"], "w", encoding="utf-8") as f:
    json.dump({"pid": pid, "exitCode": exit_code, "raw": bytes(raw).decode("utf-8", errors="replace"), "snaps": snaps}, f)
`;

  const env = buildIsolatedEnv(p, parseEnvList(opts.env));
  execFileSync("/usr/bin/python3", ["-c", py, JSON.stringify({ argv: piArgs, rows, cols, steps, outFile })], {
    cwd: p.workDir,
    env,
    timeout: Number(opts["timeout-ms"] || 20000),
  });

  const captured = JSON.parse(readFileSync(outFile, "utf8"));
  rmSync(outFile, { force: true });
  const strippedSnaps = Object.fromEntries(
    Object.entries(captured.snaps).map(([k, v]) => [k, stripVTControlCharacters(v)]),
  );
  const fullStripped = stripVTControlCharacters(captured.raw);
  const artifactPrefix = opts.label ? `${opts.label}-` : "";
  const files = {
    [`${artifactPrefix}tui-summary.json`]: {
      feature,
      runId,
      command: piArgs,
      rows,
      cols,
      steps,
      exitCode: captured.exitCode,
      snapshotLabels: Object.keys(strippedSnaps),
      rawBytes: captured.raw.length,
    },
    [`${artifactPrefix}tui-full.raw.txt`]: captured.raw,
    [`${artifactPrefix}tui-full.clean.txt`]: fullStripped,
  };
  for (const [label, text] of Object.entries(strippedSnaps)) {
    files[`${artifactPrefix}snap-${label}.txt`] = text;
  }
  const dir = writeEvidence(p.evidenceDir, feature, files);
  console.log(JSON.stringify({
    feature,
    evidenceDir: dir,
    exitCode: captured.exitCode,
    snapshots: Object.keys(strippedSnaps),
    rawBytes: captured.raw.length,
  }, null, 2));
}

async function cmdAcpBoundary(opts) {
  const runId = sanitizeRunId(opts["run-id"]);
  const feature = opts.feature || "bridge-boundaries";
  const { paths: p, meta } = loadRun(runId);

  const traceFile = join(p.evidenceDir, feature, opts["conflict-agent-md"] ? "acp-conflict-trace.json" : "acp-trace.json");
  mkdirSync(dirname(traceFile), { recursive: true });
  const agentMdPath = join(p.geminiDir, "config", "agents", "pi", "agent.md");
  const sessionFile = join(p.sessionsDir, opts["conflict-agent-md"] ? "acp-conflict.jsonl" : "acp-ok.jsonl");

  if (opts["conflict-agent-md"]) {
    mkdirSync(dirname(agentMdPath), { recursive: true });
    writeFileSync(agentMdPath, "# conflicting agent.md\n");
  } else {
    rmSync(agentMdPath, { force: true });
  }

  const res = await runRpcSession({
    p,
    piBin: meta.piBin,
    cwd: p.workDir,
    extraArgs: ["--session", sessionFile, "--provider", "antigravity", "--model", "gemini-4-neon"],
    extraEnv: { AGY_ACP_BIN: FAKE_AGY_ACP, VERIFY_ACP_TRACE: traceFile },
    withOfflineProvider: true,
    commands: [
      { id: "p1", type: "prompt", message: "Verify Antigravity ACP boundary" },
      { id: "m1", type: "get_messages" },
    ],
  });

  const bridgeStateDir = join(p.stateDir, "pi", "antigravity-bridge");
  const bridgeStateFiles = existsSync(bridgeStateDir) ? readdirSync(bridgeStateDir) : [];
  const trace = existsSync(traceFile) ? JSON.parse(readFileSync(traceFile, "utf8")) : null;
  const assistantMessages = (res.events.find((e) => e.id === "m1")?.data?.messages ?? []).filter((m) => m.role === "assistant");
  const summary = {
    feature,
    runId,
    conflictMode: Boolean(opts["conflict-agent-md"]),
    exitCode: res.exitCode,
    agentMdExists: existsSync(agentMdPath),
    bridgeStateFiles,
    trace,
    assistantStopReasons: assistantMessages.map((m) => ({ stopReason: m.stopReason, errorMessage: m.errorMessage, text: m.content?.find((b) => b.type === "text")?.text })),
  };
  const label = opts["conflict-agent-md"] ? "acp-conflict" : "acp-ok";
  const dir = writeEvidence(p.evidenceDir, feature, {
    [`${label}-summary.json`]: summary,
    [`${label}-stdout.jsonl`]: res.stdout,
    [`${label}-stderr.log`]: res.stderr,
  });
  console.log(JSON.stringify({ evidenceDir: dir, ...summary }, null, 2));
}

async function cmdClaudeBoundary(opts) {
  const runId = sanitizeRunId(opts["run-id"]);
  const feature = opts.feature || "bridge-boundaries";
  const override = opts.override || "ANTHROPIC_BASE_URL=http://127.0.0.1:9";
  const eq = override.indexOf("=");
  if (eq <= 0) fail(`invalid --override (expected KEY=VALUE): ${override}`);
  const key = override.slice(0, eq);
  const val = override.slice(eq + 1);
  const { paths: p, meta } = loadRun(runId);

  const res = await runRpcSession({
    p,
    piBin: meta.piBin,
    cwd: p.workDir,
    extraArgs: ["--no-session", "--provider", "claude-code", "--model", "claude-fable-5"],
    extraEnv: { [key]: val },
    withOfflineProvider: true,
    commands: [
      { id: "p1", type: "prompt", message: "Verify Claude subscription boundary" },
      { id: "m1", type: "get_messages" },
    ],
  });

  const claudeStateDir = join(p.stateDir, "pi", "claude-bridge");
  const claudeStateFiles = existsSync(claudeStateDir) ? readdirSync(claudeStateDir) : [];
  const assistantMessages = (res.events.find((e) => e.id === "m1")?.data?.messages ?? []).filter((m) => m.role === "assistant");
  const summary = {
    feature,
    runId,
    override: `${key}=${val}`,
    exitCode: res.exitCode,
    claudeStateFiles,
    assistantErrors: assistantMessages.map((m) => ({ stopReason: m.stopReason, errorMessage: m.errorMessage })),
  };
  const dir = writeEvidence(p.evidenceDir, feature, {
    [`claude-boundary-${key.toLowerCase()}.json`]: summary,
    [`claude-boundary-${key.toLowerCase()}.jsonl`]: res.stdout,
  });
  console.log(JSON.stringify({ evidenceDir: dir, ...summary }, null, 2));
}

function isOwnedTrackedProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmdline = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
    return /\bpi\b|verify-pi-custom|fake-agy-acp/.test(cmdline);
  } catch {
    return false;
  }
}

function cmdCleanup(opts) {
  const runId = sanitizeRunId(opts["run-id"]);
  const p = runPaths(runId);
  const killed = [];

  if (existsSync(p.pidsFile)) {
    const seen = new Set();
    for (const line of readFileSync(p.pidsFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const { pid } = JSON.parse(line);
        if (seen.has(pid) || !Number.isInteger(pid) || pid <= 1) continue;
        seen.add(pid);
        if (isOwnedTrackedProcess(pid)) {
          try {
            process.kill(pid, "SIGTERM");
            killed.push(pid);
          } catch {}
        }
      } catch {}
    }
  }

  const scratchExisted = existsSync(p.scratchDir);
  if (scratchExisted) rmSync(p.scratchDir, { recursive: true, force: true });

  const evidenceExists = existsSync(p.evidenceDir);
  const evidenceEntries = evidenceExists ? readdirSync(p.evidenceDir) : [];
  console.log(JSON.stringify({
    runId,
    killedPids: killed,
    scratchRemoved: scratchExisted && !existsSync(p.scratchDir),
    evidencePreserved: evidenceExists,
    evidenceDir: p.evidenceDir,
    evidenceEntries,
  }, null, 2));
}

const { cmd, opts } = parseArgs(process.argv.slice(2));
if (!cmd || cmd === "help" || cmd === "--help") {
  console.log(`Usage: control-pi-custom.mjs <command> [options]

Commands:
  launch [--run-id <id>]
  doctor --run-id <id>
  rpc --run-id <id> --feature <id> [--cwd <rel>] [--session <name>] [--provider <p> --model <m>] [--name <title>] [--with-offline-provider] [--child-check] [--env K=V] [--label <prefix>] --commands-json '<json>'
  seed-compacted-session --run-id <id> [--session <name>]
  tui --run-id <id> --feature <id> [--session <name>] [--provider <p> --model <m>] [--name <title>] [--with-offline-provider] [--cols <n>] [--rows <n>] [--label <prefix>] [--steps-json '<json>']
  acp-boundary --run-id <id> --feature <id> [--conflict-agent-md]
  claude-boundary --run-id <id> --feature <id> [--override KEY=VALUE]
  cleanup --run-id <id>`);
  process.exit(0);
}

const handlers = {
  launch: cmdLaunch,
  doctor: cmdDoctor,
  rpc: cmdRpc,
  "seed-compacted-session": cmdSeedCompactedSession,
  tui: cmdTui,
  "acp-boundary": cmdAcpBoundary,
  "claude-boundary": cmdClaudeBoundary,
  cleanup: cmdCleanup,
};

const fn = handlers[cmd];
if (!fn) fail(`unknown command: ${cmd}`);
Promise.resolve(fn(opts)).catch((err) => fail(err instanceof Error ? err.stack || err.message : String(err)));
