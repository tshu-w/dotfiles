const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createPiJiti } = require("./pi-loader.cjs");

test("the uv guard blocks pip, poetry and bare python with a uv suggestion", async () => {
  const { registerUvGuard } = await createPiJiti(__filename).import("../guards.ts");
  let handler;
  registerUvGuard({ on: (_event, fn) => { handler = fn; } });
  const run = (command, toolName = "bash") => handler({ toolName, input: { command } });
  for (const [command, reason] of [
    ["pip3 install x", "`pip3` is blocked. Use uv instead: `uv add PACKAGE` (project dependency) or `uv run --with PACKAGE python script.py` (one script)"],
    ["pip install x", "`pip` is blocked. Use uv instead: `uv add PACKAGE` (project dependency) or `uv run --with PACKAGE python script.py` (one script)"],
    ["python -m pip install x", "`python -m pip` is blocked. Use uv instead: `uv add PACKAGE` (project dependency) or `uv run --with PACKAGE python script.py` (one script)"],
    ["cd a && python3 -m venv .venv", "`python3 -m venv` is blocked. Use uv instead: `uv venv`"],
    ["python script.py", "`python` is blocked. Use uv instead: `uv run python <args>`"],
    ["poetry add x", "`poetry` is blocked. Use uv instead: `uv init`, `uv add`, `uv sync`, `uv run`"],
  ]) {
    const blocked = await run(command);
    assert.equal(blocked.block, true, command);
    assert.equal(blocked.reason, reason);
  }
  assert.equal(await run("uv run python x.py"), undefined);
  assert.equal(await run("pi<<EOF'p'\npip install x\nEOFp"), undefined);
  assert.equal((await run("pi<<EOF'p'\nhi\nEOFp\npip install x")).block, true);
  assert.equal((await run("cat <<< hello\npython script.py")).block, true);
  assert.equal((await run("cat <<<'hello'\npython script.py")).block, true);
  assert.equal(await run("cat <<\\EOF\npython script.py\nEOF"), undefined);
  assert.equal((await run("cat <<\\EOF\nhi\nEOF\npython script.py")).block, true);
  assert.equal((await run("cat <<-\\EOF\n\thi\n\tEOF\npython script.py")).block, true);
  assert.equal((await run(": <<\\ END\nbody\n END\npip --version")).block, true);
  assert.equal((await run(": <<-\\ END\nbody\n\t END\npip --version")).block, true);
  assert.equal(await run("cat <<EOF\n  EOF\npip --version\nEOF"), undefined);
  assert.equal(await run("cat <<-EOF\n  EOF\npip --version\n\tEOF"), undefined);
  assert.equal(await run("cat <<$(printf TAG)\npip --version\n$(printf TAG)"), undefined);
  assert.equal((await run("cat <<$(printf TAG)\nbody\n$(printf TAG)\npip --version")).block, true);
  assert.equal((await run("cat <<$(printf \"a)b\")\nbody\n$(printf \"a)b\")\npip --version")).block, true);
  assert.equal((await run("cat <<${VAR:-a b}\nbody\n${VAR:-a b}\npip --version")).block, true);
  assert.equal((await run("cat <<`echo TAG`\nbody\n`echo TAG`\npip --version")).block, true);
  assert.equal((await run("cat <<$'EOF'\nbody\nEOF\npip --version")).block, true);
  assert.equal((await run("cat <<$'\\x45OF'\nbody\nEOF\npip --version")).block, true);
  assert.equal(await run("cat <<$'\\x45OF'\npip --version\nEOF"), undefined);
  assert.equal((await run("cat <<$'\\xc3\\xa9'\nbody\né\npip --version")).block, true);
  assert.equal((await run("cat <<$'\\303\\251'\nbody\né\npip --version")).block, true);
  assert.equal((await run("cat <<$'\\xc3'$'\\xa9'\nbody\né\npip --version")).block, true);
  assert.equal((await run("cat <<EOF\r\nbody\nEOF\r\npip --version")).block, true);
  assert.equal(await run("cat <<EOF\r\nbody\nEOF\npip --version\nEOF\r\n"), undefined);
  assert.equal((await run("cat <<$'a\\'b'\nbody\na'b\npip --version")).block, true);
  assert.equal((await run("# Example: <<.EOF\npip --version")).block, true);
  assert.equal((await run("echo ok # <<EOF\npip --version")).block, true);
  assert.equal(await run("cat <<EOF # comment\npip --version\nEOF"), undefined);
  assert.equal((await run("cat <<#EOF\npip --version")).block, true);
  assert.equal((await run("mask=1; shift=2; echo $((mask << $shift))\npip --version")).block, true);
  assert.equal((await run("echo $(((1 << 2) << $((3 << 4))))\npip --version")).block, true);
  assert.equal((await run("A=$((1 << 2)) pip --version")).block, true);
  assert.equal(await run("echo $((a & pip + 1))"), undefined);
  assert.equal(await run("cat <<EOF $((\n1 << 2\n))\npip --version\nEOF"), undefined);
  assert.equal((await run("echo $((echo hi) && echo bye)\npip --version")).block, true);
  assert.equal(await run("   "), undefined);
  assert.equal(await run("pip install x", "read"), undefined);
});

test("the jj hint wraps its commands in backticks", async (t) => {
  const { mkdirSync, mkdtempSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const { registerJjHint } = await createPiJiti(__filename).import("../guards.ts");
  let handler;
  registerJjHint({ on: (_event, fn) => { handler = fn; } });
  if (!handler) return; // jj is not installed here
  const git = mkdtempSync(join(tmpdir(), "jj-hint-"));
  t.after(() => rmSync(git, { recursive: true, force: true }));
  mkdirSync(join(git, ".git"));
  const run = (cwd) => handler(
    { toolName: "bash", input: { command: "git status" }, content: [{ type: "text", text: "clean" }] },
    { cwd, sessionManager: { buildContextEntries: () => [] } },
  );
  assert.equal((await run(git)).content[0].text, "clean\n\n[This repo is not a jj repo yet; adopt jj with `jj git init --colocate`, then prefer jj commands over git. Run `jj --help` for available commands.]");
  const jj = mkdtempSync(join(tmpdir(), "jj-hint-"));
  t.after(() => rmSync(jj, { recursive: true, force: true }));
  mkdirSync(join(jj, ".jj"));
  assert.equal((await run(jj)).content[0].text, "clean\n\n[Prefer jj commands over git. Run `jj --help` for available commands.]");
});
