const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { realpathSync } = require("node:fs");
const { dirname, join } = require("node:path");
// Keep the once-per-process orphan cleanup away from the real state directory.
globalThis[Symbol.for("pi-custom:claude-orphans-removed")] = true;

const PI_PREFIX = dirname(dirname(realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim())));
const PI_PACKAGE = join(PI_PREFIX, "libexec/lib/node_modules/@earendil-works/pi-coding-agent");
const { createJiti } = require(join(PI_PACKAGE, "node_modules/jiti/lib/jiti.cjs"));

function extensionHarness() {
  const handlers = new Map();
  const commands = new Map();
  return {
    handlers,
    commands,
    pi: {
      appendEntry() {},
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerCommand(name, command) { commands.set(name, command); },
      registerProvider() {},
      registerMcpServer() {},
      getThinkingLevel() { return "off"; },
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    },
  };
}

function context(provider) {
  return {
    hasUI: true,
    mode: "print",
    cwd: "/tmp/pi-custom-test",
    model: { provider, id: "model" },
    ui: {
      setStatus() {},
      notify() {},
      setEditorComponent() { throw new Error("editor setup must be TUI-only"); },
      setFooter() { throw new Error("footer setup must be TUI-only"); },
      setWidget() { throw new Error("widget setup must be TUI-only"); },
      setTheme() { throw new Error("theme setup must be TUI-only"); },
    },
    sessionManager: {
      getBranch: () => [],
      getEntries: () => [],
      getSessionName: () => undefined,
      getSessionId: () => "session",
    },
  };
}

async function emit(harness, event, payload, ctx) {
  const results = [];
  for (const handler of harness.handlers.get(event) ?? []) results.push(await handler(payload, ctx));
  return results;
}

async function main() {
  const PI_AI = `${PI_PACKAGE}/node_modules/@earendil-works/pi-ai`;
  const jiti = createJiti(__filename, {
    interopDefault: true,
    alias: {
      "@earendil-works/pi-coding-agent": `${PI_PACKAGE}/dist/index.js`,
      "@earendil-works/pi-ai/compat": `${PI_AI}/dist/compat.js`,
      "@earendil-works/pi-ai": `${PI_AI}/dist/compat.js`,
      "@earendil-works/pi-tui": `${PI_PACKAGE}/node_modules/@earendil-works/pi-tui/dist/index.js`,
    },
  });
  const piAgent = await jiti.import("@earendil-works/pi-coding-agent");
  piAgent.initTheme("dark");
  const extension = await jiti.import("../index.ts");
  const titleStatus = await jiti.import("../title-status.ts");
  const factory = extension.default;

  const titleHarness = extensionHarness();
  titleHarness.pi.getSessionName = () => "Named session";
  titleStatus.default(titleHarness.pi);
  let rpcTitle;
  await emit(titleHarness, "session_start", {}, {
    mode: "rpc",
    ui: { setTitle: (title) => { rpcTitle = title; } },
  });
  assert.equal(rpcTitle, "π - Named session");

  const originalUpdateCheck = piAgent.DefaultPackageManager.prototype.checkForAvailableUpdates;
  const first = extensionHarness();
  const second = extensionHarness();
  await factory(first.pi);
  await factory(second.pi);
  assert.notEqual(
    piAgent.DefaultPackageManager.prototype.checkForAvailableUpdates,
    originalUpdateCheck,
    "package-update banner check should be suppressed while pi-custom is active",
  );

  const firstCtx = context("openai-codex");
  const secondCtx = context("anthropic");
  await emit(first, "session_start", { reason: "new" }, firstCtx);
  assert.equal(first.commands.has("fast"), false);
  assert.equal(first.commands.has("custom"), false);
  assert.equal(first.commands.has("preferences"), false);
  let restartNotice;
  await first.commands.get("restart").handler("", {
    ...firstCtx,
    mode: "rpc",
    ui: { ...firstCtx.ui, notify: (message, level) => { restartNotice = { message, level }; } },
    shutdown() { throw new Error("non-TUI restart must not shut down pi"); },
  });
  assert.equal(restartNotice.level, "error");
  assert.match(restartNotice.message, /restart/i);
  assert.match(restartNotice.message, /TUI/);
  await emit(second, "session_start", { reason: "new" }, secondCtx);

  const firstResults = await emit(first, "before_provider_request", { payload: { model: "x" } }, firstCtx);
  const secondResults = await emit(second, "before_provider_request", { payload: { model: "x" } }, secondCtx);
  assert.deepEqual(firstResults.filter(Boolean), []);
  assert.deepEqual(secondResults.filter(Boolean), []);

  const originalWrite = process.stdout.write;
  const originalWtSession = process.env.WT_SESSION;
  const originalKittyWindow = process.env.KITTY_WINDOW_ID;
  let notificationOutput = "";
  delete process.env.WT_SESSION;
  delete process.env.KITTY_WINDOW_ID;
  process.stdout.write = (chunk) => { notificationOutput += String(chunk); return true; };
  try {
    await emit(first, "agent_end", {}, { ...firstCtx, mode: "tui" });
    assert.equal(notificationOutput, "", "agent_end may still be followed by automatic work");
    await emit(first, "agent_settled", {}, firstCtx);
    assert.equal(notificationOutput, "", "print/RPC mode must not write terminal escape sequences");
    await emit(first, "agent_settled", {}, { ...firstCtx, mode: "tui" });
    assert.match(notificationOutput, /Ready for input/);
  } finally {
    process.stdout.write = originalWrite;
    if (originalWtSession === undefined) delete process.env.WT_SESSION;
    else process.env.WT_SESSION = originalWtSession;
    if (originalKittyWindow === undefined) delete process.env.KITTY_WINDOW_ID;
    else process.env.KITTY_WINDOW_ID = originalKittyWindow;
  }

  await emit(first, "session_shutdown", {}, firstCtx);
  assert.notEqual(piAgent.DefaultPackageManager.prototype.checkForAvailableUpdates, originalUpdateCheck);
  await emit(second, "session_shutdown", {}, secondCtx);
  assert.equal(piAgent.DefaultPackageManager.prototype.checkForAvailableUpdates, originalUpdateCheck);

  console.log("pi-custom: session state verified");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
