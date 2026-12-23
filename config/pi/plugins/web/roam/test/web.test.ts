// The web facet builds for the page: nothing it imports, the core's provider list included, needs a Node module. A
// stand-in for Pi Roam's own build (esbuild for the browser, its host packages left out), which a test can't call.

import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

it("builds the web facet for a browser", async () => {
	const built = await build({
		entryPoints: [fileURLToPath(new URL("../web.tsx", import.meta.url))],
		bundle: true,
		write: false,
		platform: "browser",
		format: "esm",
		jsx: "automatic",
		external: ["@earendil-works/*", "react", "react/*", "react-dom", "react-dom/*"],
		logLevel: "silent",
	});
	assert.deepEqual(built.errors, []);
});
