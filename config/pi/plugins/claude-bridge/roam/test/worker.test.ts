// The plugin on a session's worker, as the server ships it: its worker facet loads (the Agent SDK external, loaded
// when the script runs; the bridge bundled). No request is sent: that would run Claude Code.

import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

it("loads its worker facet on a session's worker", async (t) => {
	const s = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	t.after(() => s.close(context));
	const h = await testHarness(s, { plugins: [ROOT] }, context);
	t.after(() => h.close(context));
	// The harness's worker has no providers plugin to serve the request code's registry: the contribution that says the
	// facet ran is reported undeclared, and nothing else is.
	assert.deepEqual(h.errors, [
		{ kind: "registry_undeclared", registry: "pi.providers.code", plugins: ["claude-bridge/roam"] },
	]);
});
