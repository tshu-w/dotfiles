# Provider routing and session isolation

`pi-custom` registers the `claude-code` and `antigravity` providers, routes requests to each session's own bridge while isolating unknown or one-shot requests into disposable bridges, keeps TUI-only UI hooks out of RPC/print sessions, and defaults `openai-responses` text verbosity to `"low"`.

## Sub-features

- `provider-catalog` registers `claude-code` models (filtering dated `-\d{8}` IDs) and hydrates `antigravity` models offline from `models-store.json`.
- `router-isolation` routes known `sessionId` calls to that session's bridge, isolates unknown/unidentified calls to temporary bridges, and enforces `isolateDisableContinuation` for Antigravity.
- `non-tui-isolation` skips `setEditorComponent`, `setFooter`, `setWidget`, and terminal ready-bell escape sequences in RPC/print modes.
- `codex-verbosity` injects `text.verbosity = "low"` for `openai` `openai-responses` requests only when unset.
- `clamped-output` converts empty assistant responses after clamped `max_tokens` requests into `context_length_exceeded` errors.

## How to get to it (user POV)

- Run `pi --list-models` or RPC `get_available_models` to inspect registered `claude-code` and `antigravity` models.
- Run concurrent sessions or subagents (e.g., parent session + child `createAgentSession`) without cross-session bridge leakage.
- Use `pi --mode rpc` or `pi -p` without receiving TUI widgets or terminal bell escapes on stdout.

## Driving it with control-pi-custom

Preconditions:

- `"$CTL" launch --run-id "$RUN_ID"` succeeded (seeding `agent/models-store.json` with `antigravity/gemini-4-neon`) and `"$CTL" doctor --run-id "$RUN_ID"` reports `"healthy": true`.

- **Inspect registered providers and switch models in real RPC.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature provider-routing-isolation --label models \
    --with-offline-provider --provider verify-offline --model stub \
    --commands-json '[{"id":"m1","type":"get_available_models"},{"id":"sm1","type":"set_model","provider":"claude-code","modelId":"claude-fable-5"},{"id":"sm2","type":"set_model","provider":"antigravity","modelId":"gemini-4-neon"},{"id":"st","type":"get_state"}]'
  ```
  `m1` lists `claude-code` (no `-\d{8}` dated IDs) and `antigravity/gemini-4-neon`; `sm1` and `sm2` succeed; `st` reports `model.provider === "antigravity"`.
- **Confirm RPC stdout stays free of terminal notification escapes.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature provider-routing-isolation --label no-tui-escapes \
    --with-offline-provider --provider verify-offline --model stub \
    --commands-json '[{"id":"p1","type":"prompt","message":"ping"}]'
  ```
  `no-tui-escapes-stdout.jsonl` contains valid JSON lines only and does not contain `\x1b]777;notify` or `\x1b]99;`.
- **Verify router isolation, Codex verbosity, and clamped-output classification.** Run:
  ```bash
  node config/pi/scripts/isolated-test.mjs --test \
    config/pi/extensions/pi-custom/tests/session-provider-router.test.ts \
    config/pi/extensions/pi-custom/tests/codex.test.cjs \
    config/pi/extensions/pi-custom/tests/clamped-output.test.cjs \
    config/pi/extensions/pi-custom/tests/isolation.test.cjs
  ```
  All four test files pass with exit code `0`.

## Gotchas

- `antigravity` registers an empty initial model array until `refreshModels` runs. Without an `antigravity` entry in `models-store.json`, `--offline` runs will not list `antigravity/gemini-4-neon`.
- Switching to `claude-code` or `antigravity` succeeds without network calls; sending a `prompt` on those providers triggers their respective bridge boundaries (see [Bridge boundaries](./bridge-boundaries.md)).
