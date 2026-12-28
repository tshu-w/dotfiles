const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createPiJiti } = require("./pi-loader.cjs");

test("questionnaire throws its failures and words its texts as the other tools do", async () => {
  const { default: questionnaire } = await createPiJiti(__filename).import("../questionnaire.ts");
  let tool;
  questionnaire({ registerTool: (t) => { tool = t; } });
  assert.equal(tool.parameters.properties.questions.items.properties.label.description, "Short contextual label for tab bar, e.g. 'Scope', 'Priority' (default: Q1, Q2, ...)");
  assert.equal(tool.parameters.properties.questions.items.properties.options.items.properties.description.description, "Optional description shown below `label`");
  const question = { id: "a", prompt: "Pick", options: [{ value: "x", label: "X" }] };
  const run = (questions, ctx) => tool.execute("id", { questions }, undefined, undefined, ctx);
  const tui = (answer) => ({ mode: "tui", ui: { custom: async () => answer } });
  await assert.rejects(run([question], { mode: "print" }), { message: "UI not available: non-interactive mode" });
  await assert.rejects(run([], tui()), { message: "`questions` must contain at least one question." });
  await assert.rejects(run([question], tui(undefined)), { message: "UI not available: no terminal attached" });
  const cancelled = await run([question], tui({ questions: [], answers: [], cancelled: true }));
  assert.equal(cancelled.content[0].text, "User cancelled the questionnaire.");
  // Pi gives a thrown error's result empty details.
  const failed = tool.renderResult({ content: [{ type: "text", text: "UI not available: no terminal attached" }], details: {}, isError: true }, {}, { fg: (_c, t) => t });
  assert.match(failed.render(80).join("\n"), /UI not available: no terminal attached/);
});
