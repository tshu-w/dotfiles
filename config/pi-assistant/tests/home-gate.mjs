// The tests' home gate (README.md, "Tests"): loaded in the test process by setup.mjs and, through `--import` in
// NODE_OPTIONS, in every Node process it starts. Through `fs` and `process.loadEnvFile` it refuses any write in the
// user's home, any read there but of the code the tests run (MILO_TEST_CODE_ROOTS, and metadata of their parents), and
// any access to Milo's env file with the real token (MILO_TEST_ENV_FILE). A refusal fails the call with
// ERR_MILO_TEST_HOME_DENIED and is written to MILO_TEST_GATE_LOG, which fails the test.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CODE = "ERR_MILO_TEST_HOME_DENIED";
const realpath = fs.realpathSync.native;
const append = fs.appendFileSync;

const within = (dir, file) => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

// The real path of `target`, or of its nearest existing parent joined with the rest; undefined for a file descriptor.
function resolved(target) {
  if (target instanceof URL) target = fileURLToPath(target);
  else if (Buffer.isBuffer(target)) target = target.toString();
  if (typeof target !== "string") return undefined;
  const absolute = path.resolve(target);
  for (let dir = absolute, rest = ""; ;) {
    try { return path.join(realpath(dir), rest); } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return absolute;
    rest = path.join(path.basename(dir), rest);
    dir = parent;
  }
}

/**
 * Why the gate refuses `kind` ("meta", "read" or "write") access to `target`, or undefined. Touches no contents. Both
 * where a symbolic link leads and the link itself count.
 */
export function refusal(target, kind) {
  const file = resolved(target);
  if (file === undefined) return;
  const absolute = path.resolve(target instanceof URL ? fileURLToPath(target) : String(target));
  const files = [file, path.join(resolved(path.dirname(absolute)), path.basename(absolute))];
  const envFile = process.env.MILO_TEST_ENV_FILE;
  if (envFile && files.includes(resolved(envFile))) return "Milo's env file";
  const home = resolved(process.env.MILO_TEST_USER_HOME || userInfo().homedir);
  const roots = (process.env.MILO_TEST_CODE_ROOTS || "").split(path.delimiter).filter(Boolean).map(resolved);
  for (const file of files) {
    if (!within(home, file)) continue;
    if (kind === "write") return "a write in the user's home";
    if (!roots.some((root) => within(root, file) || (kind === "meta" && within(file, root)))) return "a read in the user's home";
  }
}

const refuse = (what, target, why) => {
  const line = `${process.pid} home ${what} ${target}: ${why} (${process.argv.slice(1, 3).join(" ")})`;
  if (process.env.MILO_TEST_GATE_LOG) try { append(process.env.MILO_TEST_GATE_LOG, `${line}\n`); } catch {}
  return Object.assign(new Error(`Milo tests: ${why}: ${what} ${target}`), { code: CODE });
};

const writing = (flags) => typeof flags === "number"
  ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_TRUNC)) !== 0
  : typeof flags === "string" && /[wa+]/.test(flags);

// The kinds of the path arguments of each function.
const KINDS = {
  ...Object.fromEntries(["access", "stat", "lstat", "statfs", "realpath", "readlink"].map((name) => [name, ["meta"]])),
  ...Object.fromEntries(["readFile", "readdir", "opendir", "createReadStream", "watch", "watchFile"].map((name) => [name, ["read"]])),
  ...Object.fromEntries(["appendFile", "chmod", "chown", "lchmod", "lchown", "lutimes", "utimes", "mkdir", "mkdtemp", "rm", "rmdir",
    "unlink", "truncate", "writeFile", "createWriteStream"].map((name) => [name, ["write"]])),
  symlink: [undefined, "write"], rename: ["write", "write"], copyFile: ["read", "write"], cp: ["read", "write"], link: ["read", "write"],
};
const kindsOf = (name, args) => name === "open" ? [writing(args[1]) ? "write" : "read"] : KINDS[name];

function wrap(target, key, name, style) {
  const original = target[key];
  if (typeof original !== "function") return;
  const check = (args) => {
    for (const [index, kind] of kindsOf(name, args).entries()) {
      const why = kind && refusal(args[index], kind);
      if (why) return refuse(name, String(args[index]), why);
    }
  };
  const wrapped = function (...args) {
    const error = check(args);
    if (!error) return original.apply(this, args);
    if (style === "promise") return Promise.reject(error);
    const callback = style === "callback" && args.at(-1);
    if (typeof callback === "function") return void process.nextTick(callback, error);
    throw error;
  };
  if (typeof original.native === "function") {
    const native = original.native;
    wrapped.native = function (...args) {
      const error = check(args);
      if (!error) return native.apply(this, args);
      const callback = style === "callback" && args.at(-1);
      if (typeof callback === "function") return void process.nextTick(callback, error);
      throw error;
    };
  }
  target[key] = wrapped;
}

if (!globalThis[Symbol.for("milo.home-gate")]) {
  globalThis[Symbol.for("milo.home-gate")] = true;
  for (const name of [...Object.keys(KINDS), "open"]) {
    const streamOrWatch = /^create|^watch/.test(name);
    wrap(fs, name, name, streamOrWatch ? "sync" : "callback");
    wrap(fs, `${name}Sync`, name, "sync");
    wrap(fs.promises, name, name, "promise");
  }
  syncBuiltinESMExports();

  const loadEnvFile = process.loadEnvFile;
  process.loadEnvFile = function (file = ".env") {
    const why = refusal(file, "read");
    if (why) throw refuse("loadEnvFile", String(file), why);
    loadEnvFile.call(this, file);
    if (process.env.MILO_TEST_ENV_LOG) append(process.env.MILO_TEST_ENV_LOG, `${resolved(file)}\n`);
  };
}
