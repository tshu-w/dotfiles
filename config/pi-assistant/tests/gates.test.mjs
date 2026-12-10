import { assertNoCredentials, isCredentialVariable, repo, takeRefusals } from "./setup.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import test from "node:test";
import { refusal } from "./home-gate.mjs";

// A Node process as the tests start one, with this process's environment, and `env`; its last line of output is JSON.
function node(t, code, env = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "milo-gate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = path.join(directory, "refused.log");
  const { NODE_TEST_CONTEXT, ...own } = process.env;
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code],
    { cwd: directory, encoding: "utf8", env: { ...own, MILO_TEST_GATE_LOG: log, ...env } });
  assert.equal(ran.status, 0, ran.stderr);
  const refused = (() => { try { return readFileSync(log, "utf8").trim().split("\n"); } catch { return []; } })();
  return { directory, output: JSON.parse(ran.stdout.trim().split("\n").at(-1)), refused };
}

const userHome = userInfo().homedir;
const inside = (dir, file) => file === dir || file.startsWith(`${dir}/`);

test("credentials: the test process drops them, and no process it starts gets their values", (t) => {
  const fake = { OPENAI_API_KEY: "sk-fake-milo-gate", TELEGRAM_BOT_TOKEN: "000:fake-milo-gate", MILO_FAKE_SECRET: "fake-milo-gate-secret", AWS_PROFILE: "fake-milo-gate" };
  const setup = new URL("setup.mjs", import.meta.url).href;
  const { output } = node(t, `
    const { assertNoCredentials } = await import(${JSON.stringify(setup)});
    let leak = false;
    try { assertNoCredentials({ RENAMED: "sk-fake-milo-gate" }); } catch { leak = true; }
    console.log(JSON.stringify({ names: Object.keys(process.env), leak }));`, fake);
  for (const name of Object.keys(fake)) assert.ok(!output.names.includes(name), name);
  assert.equal(output.leak, true, "a credential's value is caught under another name");
  assert.deepEqual(Object.keys(process.env).filter(isCredentialVariable), []);
  assert.deepEqual(assertNoCredentials({ OPENAI_API_KEY: "sk-test" }), { OPENAI_API_KEY: "sk-test" });
});

// Each process checks for the gate before it tries, so that a missing gate fails here without reaching out.
test("network: this process and those it starts reach loopback only", async (t) => {
  assert.equal(globalThis[Symbol.for("milo.net-gate")], true);
  const outside = await new Promise((resolve) => net.connect(443, "192.0.2.1").on("error", (error) => resolve(error.code)).on("connect", function () { this.destroy(); resolve("connected"); }));
  assert.equal(outside, "ERR_MILO_TEST_NET_DENIED");
  assert.equal(takeRefusals().length, 1);
  const { output, refused } = node(t, `
    import net from "node:net";
    import dns from "node:dns/promises";
    if (!globalThis[Symbol.for("milo.net-gate")]) { console.log(JSON.stringify({ gate: false })); process.exit(); }
    const outcome = (promise) => promise.then(() => "allowed", (error) => error.cause?.code ?? error.code ?? String(error));
    const server = net.createServer((socket) => socket.end("ok"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const loopback = await new Promise((resolve, reject) => net.connect(server.address().port, "127.0.0.1").on("data", (data) => resolve(String(data))).on("error", reject));
    server.close();
    const tcp = await outcome(new Promise((resolve, reject) => net.connect({ host: "192.0.2.1", port: 443, timeout: 3000 })
      .on("error", reject).on("timeout", () => reject(new Error("timeout"))).on("connect", resolve)));
    const lookup = await outcome(dns.lookup("milo-gate.invalid"));
    const fetched = await outcome(fetch("http://192.0.2.1/", { signal: AbortSignal.timeout(3000) }));
    console.log(JSON.stringify({ loopback, tcp, lookup, fetched }));`);
  assert.deepEqual(output, { loopback: "ok", tcp: "ERR_MILO_TEST_NET_DENIED", lookup: "ERR_MILO_TEST_NET_DENIED", fetched: "ERR_MILO_TEST_NET_DENIED" });
  assert.equal(refused.length, 3);
});

test("home: tests have homes of their own, and no process they start reads the user's home or Milo's env file", (t) => {
  assert.ok(!inside(userHome, homedir()));
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) assert.ok(!inside(userHome, process.env[name]), name);
  // The real env file is the one refused, checked without reading it.
  assert.equal(process.env.MILO_TEST_ENV_FILE, path.join(repo, "pi-assistant.env"));
  assert.equal(refusal(process.env.MILO_TEST_ENV_FILE, "read"), "Milo's env file");
  // A fake one in its place, which the started process may not read by any means.
  const decoy = path.join(mkdtempSync(path.join(tmpdir(), "milo-decoy-")), "pi-assistant.env");
  t.after(() => rmSync(path.dirname(decoy), { recursive: true, force: true }));
  writeFileSync(decoy, "TELEGRAM_BOT_TOKEN=fake-milo-decoy\n");
  const probe = path.join(userHome, ".milo-gate-probe-absent");
  const { output, refused } = node(t, `
    import fs, { readFileSync } from "node:fs";
    import { homedir } from "node:os";
    const outcome = (run) => { try { run(); return "allowed"; } catch (error) { return error.code; } };
    const decoy = ${JSON.stringify(decoy)}, probe = ${JSON.stringify(probe)};
    console.log(JSON.stringify({
      home: homedir(),
      loadEnvFile: outcome(() => process.loadEnvFile(decoy)),
      readFileSync: outcome(() => readFileSync(decoy)),
      promises: await fs.promises.readFile(decoy).then(() => "allowed", (error) => error.code),
      readHome: outcome(() => fs.readFileSync(probe)),
      listHome: outcome(() => fs.readdirSync(${JSON.stringify(userHome)})),
      writeHome: outcome(() => fs.mkdirSync(probe + "/x")),
      code: outcome(() => fs.readFileSync(${JSON.stringify(path.join(repo, "milo.md"))})),
      token: process.env.TELEGRAM_BOT_TOKEN ?? null,
    }));`, { MILO_TEST_ENV_FILE: decoy });
  const denied = "ERR_MILO_TEST_HOME_DENIED";
  assert.ok(!inside(userHome, output.home));
  assert.deepEqual({ ...output, home: undefined }, {
    home: undefined, loadEnvFile: denied, readFileSync: denied, promises: denied, readHome: denied, listHome: denied, writeHome: denied, code: "allowed", token: null,
  });
  assert.equal(refused.length, 6);
});

test("home: a symbolic link in the home counts as the home, wherever it leads", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "milo-link-"));
  const previous = process.env.MILO_TEST_USER_HOME;
  t.after(() => { process.env.MILO_TEST_USER_HOME = previous; rmSync(directory, { recursive: true, force: true }); });
  mkdirSync(path.join(directory, "home"));
  mkdirSync(path.join(directory, "outside"));
  symlinkSync(path.join(directory, "outside"), path.join(directory, "home/link"));
  process.env.MILO_TEST_USER_HOME = path.join(directory, "home");
  assert.equal(refusal(path.join(directory, "home/link"), "write"), "a write in the user's home");
  assert.equal(refusal(path.join(directory, "outside"), "write"), undefined);
});
