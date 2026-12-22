// Pi's package directory for the tests and scripts, found as pi-agents' pd finds it: PI_PACKAGE_DIR when it names
// the package, the package `pi` lies in when npm links it, or else the one Pi reports when run, as when `pi` is a
// script that starts it (Homebrew, the official installer, Nix, or ~/.local/bin/pi).
const { execFileSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");

const NAME = "@earendil-works/pi-coding-agent";

function isPackage(dir) {
  try { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name === NAME; } catch { return false; }
}

function packageOf(file) {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) if (isPackage(dir)) return dir;
}

let found;
function piPackage() {
  if (found) return found;
  if (process.env.PI_PACKAGE_DIR && isPackage(process.env.PI_PACKAGE_DIR)) return (found = realpathSync(process.env.PI_PACKAGE_DIR));
  const pi = execFileSync("/usr/bin/which", ["pi"], { encoding: "utf8" }).trim();
  found = packageOf(realpathSync(pi));
  if (found) return found;
  const dir = mkdtempSync(join(tmpdir(), "pi-package-")), probe = join(dir, "probe.mjs");
  writeFileSync(probe, "export default function () { process.stdout.write(`\\npi-package:${process.argv[1]}\\n`, () => process.exit(0)); }\n");
  try {
    const out = execFileSync(pi, ["--no-extensions", "-e", probe, "--help"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, env: { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(dir, "agent") },
    });
    const script = /^pi-package:(.+)$/m.exec(out)?.[1];
    if (script && existsSync(script)) found = packageOf(realpathSync(script));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  if (!found) throw new Error(`Cannot find Pi from ${pi}. Check that "${pi} --version" works.`);
  return found;
}

module.exports = { piPackage };
