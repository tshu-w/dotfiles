const assert = require("node:assert/strict");
const { test, before } = require("node:test");
const { execFileSync } = require("node:child_process");
const { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { createPiJiti } = require("./pi-loader.cjs");
let custom;

before(async () => {
  const jiti = createPiJiti(__filename);
  custom = await jiti.import("../index.ts");
});

test("one Pi instance claims each package update and a crashed claim expires", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-custom-update-"));
  const state = join(directory, "package-update.json"), lock = join(directory, "package-update.lock");
  const now = Date.now();
  assert.equal(custom.claimPackageUpdate(state, lock, now), true);
  assert.equal(custom.claimPackageUpdate(state, lock, now + 1), false);
  assert.equal(existsSync(lock), false);
  // Another instance holds the lock: skip, unless the lock was left long ago.
  const later = now + 7 * 60 * 60 * 1000;
  writeFileSync(lock, "");
  utimesSync(lock, new Date(later - 1000), new Date(later - 1000));
  assert.equal(custom.claimPackageUpdate(state, lock, later), false);
  utimesSync(lock, new Date(later - 120_000), new Date(later - 120_000));
  assert.equal(custom.claimPackageUpdate(state, lock, later), true);
});

test("only git package clones with local work are reported", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-custom-git-"));
  for (const repo of ["dirty", "clean", "plain"]) mkdirSync(join(root, "host", "owner", repo), { recursive: true });
  writeFileSync(join(root, "README"), "not a host directory");
  for (const repo of ["dirty", "clean"]) execFileSync("git", ["init", "-q", join(root, "host", "owner", repo)]);
  writeFileSync(join(root, "host", "owner", "dirty", "notes.txt"), "local work");
  assert.deepEqual(await custom.findDirtyGitPackages(root), ["owner/dirty"]);
});

test("/restart skips a directory named pi on PATH", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-custom-path-"));
  const shadow = join(directory, "shadow"), bin = join(directory, "bin");
  mkdirSync(join(shadow, "pi"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "pi"), "#!/bin/sh\n");
  chmodSync(join(bin, "pi"), 0o755);
  assert.equal(custom.piOnPath(`${shadow}:${bin}`), join(bin, "pi"));
  assert.equal(custom.piOnPath(shadow), undefined);
});

test("the extension update tells of what it changed, of a failure, and of nothing else", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-custom-agent-")), cwd = mkdtempSync(join(tmpdir(), "pi-custom-project-"));
  const repo = join(agentDir, "git", "host", "owner", "repo"), nested = join(cwd, ".pi", "git", "host", "group", "sub", "repo");
  for (const dir of [repo, nested]) execFileSync("git", ["init", "-q", dir]);
  const commit = (dir) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
  const install = (root, versions) => {
    mkdirSync(join(root, "npm"), { recursive: true });
    writeFileSync(join(root, "npm", "package.json"), JSON.stringify({ dependencies: Object.fromEntries(Object.keys(versions).map((name) => [name, "*"])) }));
    for (const [name, version] of Object.entries(versions)) {
      mkdirSync(join(root, "npm", "node_modules", name), { recursive: true });
      writeFileSync(join(root, "npm", "node_modules", name, "package.json"), JSON.stringify({ name, version }));
    }
  };
  install(agentDir, { a: "1.0.0", b: "1.0.0" });
  install(join(cwd, ".pi"), { c: "1.0.0" });
  const run = async (update) => { const notes = []; await custom.updateExtensions(agentDir, cwd, (text, level) => notes.push([level, text]), update); return notes; };
  const updated = [["info", "Extensions updated. Run /restart to load them."]], failed = [["warning", "Extension update failed. Run `pi update --extensions` to see why."]];
  assert.deepEqual(await run(async () => 0), []);
  // The same versions, listed in another order.
  assert.deepEqual(await run(async () => (install(agentDir, { b: "1.0.0", a: "1.0.0" }), 0)), []);
  assert.deepEqual(await run(async () => (install(agentDir, { a: "1.0.0", b: "1.1.0" }), 0)), updated);
  assert.deepEqual(await run(async () => (install(join(cwd, ".pi"), { c: "1.1.0" }), 0)), updated);
  assert.deepEqual(await run(async () => (commit(nested), 0)), updated);
  assert.deepEqual(await run(async () => 1), failed);
  assert.deepEqual(await run(async () => { throw new Error("spawn failed"); }), failed);
  // A user clone's new commit, the last change here: a clone with commits not on a remote counts as local work.
  assert.deepEqual(await run(async () => (commit(repo), 0)), updated);
  writeFileSync(join(repo, "notes.txt"), "local work");
  let ran = false;
  assert.deepEqual(await run(async () => { ran = true; return 0; }), [["warning", "Skipped extension updates (local changes in owner/repo)"]]);
  assert.equal(ran, false);
});
