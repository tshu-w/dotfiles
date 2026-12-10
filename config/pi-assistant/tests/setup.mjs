// Every test file imports this first (README.md, "Tests"). It drops the user's credentials from the environment, gives the
// test process a home and XDG directories of its own, and installs the network and home gates here and, through
// NODE_OPTIONS, in every Node process the tests start.
import "./net-gate.mjs";
import "./home-gate.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { afterEach } from "node:test";
import { fileURLToPath } from "node:url";

/** Provider keys (pi-ai's env-api-keys.js) and any other secret-like variable, as Milo's TELEGRAM_BOT_TOKEN. */
export const isCredentialVariable = (name) =>
  /(_API_KEY|_TOKEN|_TOKEN_FILE|_SECRET|_SECRET_ACCESS_KEY|_PASSWORD)$|^(AWS|ANTHROPIC|TELEGRAM)_|^GOOGLE_APPLICATION_CREDENTIALS$/.test(name);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const removed = new Set();
for (const [name, value] of Object.entries(process.env)) {
  if (!isCredentialVariable(name)) continue;
  if (value && value.length >= 8) removed.add(digest(value));
  delete process.env[name];
}
/** Throws where `env` has a value of a credential this process had, by any name; returns `env`. */
export function assertNoCredentials(env) {
  const found = Object.entries(env).filter(([, value]) => value && removed.has(digest(value))).map(([name]) => name);
  if (found.length) throw new Error(`A test's process would get the user's credentials, in ${found.join(", ")}`);
  return env;
}

export const repo = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const userHome = process.env.MILO_TEST_USER_HOME || userInfo().homedir;
// No programs of the user's home, which looking them up would read.
process.env.PATH = process.env.PATH.split(path.delimiter).filter((dir) => dir !== userHome && !dir.startsWith(`${userHome}/`)).join(path.delimiter);
/** The old pd's package, which the end-to-end test runs, found as it runs, without reading the user's home through Node. */
export const pdRoot = path.resolve(execFileSync("/bin/realpath", [execFileSync("which", ["pd"], { encoding: "utf8" }).trim()], { encoding: "utf8" }).trim(), "../..");

// Real, as Pi records a session's cwd.
const base = realpathSync(mkdtempSync(path.join(tmpdir(), "milo-test-")));
for (const dir of ["user", "config", "data", "state", "cache"]) mkdirSync(path.join(base, dir));
const gates = ["net-gate.mjs", "home-gate.mjs"].map((file) => `--import ${new URL(file, import.meta.url).href}`);
Object.assign(process.env, {
  HOME: path.join(base, "user"),
  XDG_CONFIG_HOME: path.join(base, "config"),
  XDG_DATA_HOME: path.join(base, "data"),
  XDG_STATE_HOME: path.join(base, "state"),
  XDG_CACHE_HOME: path.join(base, "cache"),
  MILO_TEST_USER_HOME: userHome,
  MILO_TEST_CODE_ROOTS: [repo, pdRoot].join(path.delimiter),
  MILO_TEST_ENV_FILE: path.join(repo, "pi-assistant.env"),
  MILO_TEST_GATE_LOG: path.join(base, "refused.log"),
  NODE_OPTIONS: [process.env.NODE_OPTIONS, ...gates].filter(Boolean).join(" "),
});

/** The environment of a process a test starts: only what it needs of this one's, and `values`. */
export const isolatedEnv = (values = {}) => assertNoCredentials({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|LANG|TMPDIR|HOME|NODE_OPTIONS)$|^XDG_|^MILO_TEST_/.test(name))),
  PI_OFFLINE: "1",
  ...values,
});

let seen = 0;
/** Refusals of the gates since the last look, which a test that makes them on purpose takes. */
export function takeRefusals() {
  const log = process.env.MILO_TEST_GATE_LOG;
  const size = statSync(log, { throwIfNoEntry: false })?.size ?? 0;
  if (size <= seen) return [];
  const lines = readFileSync(log).subarray(seen, size).toString("utf8").trim().split("\n");
  seen = size;
  return lines;
}
if (process.env.NODE_TEST_CONTEXT) afterEach(() => {
  const refused = takeRefusals();
  if (refused.length) throw new Error(`Refused by the test gates (README.md):\n${refused.join("\n")}`);
});
process.on("exit", () => {
  const refused = takeRefusals();
  if (refused.length) (process.stderr.write(`Refused by the test gates (README.md):\n${refused.join("\n")}\n`), process.exitCode ||= 1);
  if (existsSync(base)) rmSync(base, { recursive: true, force: true });
});
