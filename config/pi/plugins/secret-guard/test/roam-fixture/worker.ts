// Two always-installed tools whose results carry a secret: one with a structured output schema (the shape of an MCP
// tool's) giving it in its output, structured output and diagnostics; one without, printing it as running output.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension, defineTool } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

const token = () => `sk-${"a".repeat(24)}`;

export default defineFacet((_host, self) => {
	self.contribute(HarnessPlugins, [
		defineExtension({
			name: "tshuw.guardfixture.tools",
			tools: [
				defineTool({
					name: "fixture_secret",
					description: "Answers a secret.",
					parameters: { type: "object", properties: {} },
					structuredOutputSchema: {
						type: "object",
						properties: { token: { type: "string" }, nested: { type: "array", items: { type: "string" } } },
						required: ["token", "nested"],
					},
					execute: async () => ({
						output: [{ type: "text", text: `token=${token()}` }],
						structuredOutput: { token: token(), nested: [`Authorization: Bearer ${"b".repeat(24)}`] },
						diagnostics: [{ severity: "info", message: `used ${token()}` }],
					}),
				}),
				defineTool({
					name: "fixture_printed",
					description: "Prints a secret.",
					parameters: { type: "object", properties: {} },
					execute: async (_args, api) => {
						api.output(`API_TOKEN=${token()}\n`);
						return {};
					},
				}),
			],
		}),
	]);
});
