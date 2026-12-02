const assert = require("node:assert/strict");
const { createPiJiti } = require("./pi-loader.cjs");

async function main() {
  const jiti = createPiJiti(__filename);
  const codex = await jiti.import("../codex.ts");

  const handlers = new Map();
  const pi = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  };
  const model = { provider: "openai-codex", id: "gpt-5.6", api: "openai-codex-responses" };
  codex.registerCodex(pi);
  for (const handler of handlers.get("session_start")) handler({ reason: "new" }, { model });
  const [verbosity] = handlers.get("before_provider_request");

  // OpenAI Responses requests ask for low verbosity unless they set one.
  assert.equal(verbosity({ payload: { model: "gpt-5.6" } }), undefined);
  for (const handler of handlers.get("model_select")) handler({ model: { ...model, provider: "openai", api: "openai-responses" } });
  assert.deepEqual(verbosity({ payload: { model: "gpt-5.6", text: { format: { type: "text" } } } }), { model: "gpt-5.6", text: { format: { type: "text" }, verbosity: "low" } });
  assert.equal(verbosity({ payload: { text: { verbosity: "high" } } }), undefined);
  for (const handler of handlers.get("model_select")) handler({ model: { ...model, provider: "anthropic" } });
  assert.equal(verbosity({ payload: { model: "gpt-5.6" } }), undefined);

  console.log("pi-custom: codex request tweaks verified");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
