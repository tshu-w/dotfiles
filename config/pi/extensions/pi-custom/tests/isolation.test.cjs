const assert = require("node:assert/strict");
const { userInfo } = require("node:os");
const { test } = require("node:test");

test("tests run isolated from the user's home, credentials, and network", () => {
  const home = userInfo().homedir;
  for (const name of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
    const value = process.env[name];
    assert.ok(value && value !== home && !value.startsWith(`${home}/`), `${name} is not isolated; run the tests with npm test`);
  }
  assert.equal(process.env.PI_OFFLINE, "1");
  assert.deepEqual(Object.keys(process.env).filter((name) => /KEY|TOKEN|SECRET|PASSWORD|^PI_CODING_AGENT_|^PI_AGENTS_/.test(name)), []);
});
