const { execFileSync } = require("node:child_process");
const { realpathSync } = require("node:fs");
const { dirname, join } = require("node:path");

const PI_PREFIX = dirname(dirname(realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim())));
const PI_PACKAGE = join(PI_PREFIX, "libexec/lib/node_modules/@earendil-works/pi-coding-agent");
const { createJiti } = require(join(PI_PACKAGE, "node_modules/jiti/lib/jiti.cjs"));

const PI_ALIASES = Object.freeze({
  "@earendil-works/pi-coding-agent": join(PI_PACKAGE, "dist/index.js"),
  "@earendil-works/pi-agent-core": join(PI_PACKAGE, "node_modules/@earendil-works/pi-agent-core/dist/index.js"),
  "@earendil-works/pi-tui": join(PI_PACKAGE, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  "@earendil-works/pi-ai/providers/all": join(PI_PACKAGE, "node_modules/@earendil-works/pi-ai/dist/providers/all.js"),
  "@earendil-works/pi-ai/compat": join(PI_PACKAGE, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
  "@earendil-works/pi-ai/models": join(PI_PACKAGE, "node_modules/@earendil-works/pi-ai/dist/models.js"),
  "@earendil-works/pi-ai/oauth": join(PI_PACKAGE, "node_modules/@earendil-works/pi-ai/dist/oauth.js"),
  "@earendil-works/pi-ai": join(PI_PACKAGE, "dist/core/extensions/pi-ai-extension-view.js"),
  typebox: join(PI_PACKAGE, "node_modules/typebox/build/index.mjs"),
  "typebox/compile": join(PI_PACKAGE, "node_modules/typebox/build/compile/index.mjs"),
  "typebox/value": join(PI_PACKAGE, "node_modules/typebox/build/value/index.mjs"),
});

function createPiJiti(filename, options = {}) {
  return createJiti(filename, {
    interopDefault: true,
    ...options,
    alias: { ...PI_ALIASES, ...options.alias },
  });
}

module.exports = { PI_PACKAGE, PI_ALIASES, createPiJiti };
