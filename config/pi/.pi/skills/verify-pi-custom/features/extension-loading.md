# Extension loading

Loading `pi-custom` brings `index.ts`, `title-status.ts`, and `questionnaire.ts` into the `pi` runtime cleanly in both top-level sessions and shared-runtime child sessions, registers `/restart`, updates the window title, and rejects TUI-only features cleanly in non-TUI modes.

## Sub-features

- `load-clean` loads `index.ts`, `title-status.ts`, and `questionnaire.ts` with zero `extension_error` events.
- `title-rpc` emits `setTitle` (`π` or `π - <name>`) on `session_start` via `title-status.ts`.
- `restart-non-tui` registers `/restart` and reports an error without shutting down `pi` in RPC/print mode.
- `questionnaire-non-tui` returns a non-interactive error result when `questionnaire` is called outside TUI mode.
- `child-session-load` loads `pi-custom/index.ts` in a child `createAgentSession` sharing the parent `modelRuntime` with zero load or runtime errors.

## How to get to it (user POV)

- Start `pi` in interactive TUI, print (`pi -p`), or RPC (`pi --mode rpc`) with `config/pi/extensions/pi-custom/{index.ts,title-status.ts,questionnaire.ts}` configured in `settings.json` or passed via `-e`.
- Invoke `/restart` in the prompt or trigger the `questionnaire` tool from a session.
- Spawn a subagent sharing the parent's `modelRuntime` (as `pi-agents` does).

## Driving it with control-pi-custom

Preconditions:

- `"$CTL" launch --run-id "$RUN_ID"` succeeded and `"$CTL" doctor --run-id "$RUN_ID"` reports `"healthy": true`.

- **Verify top-level load, title, and `/restart` non-TUI rejection.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature extension-loading --label top-level \
    --with-offline-provider --provider verify-offline --model stub --name LoadCheck \
    --commands-json '[{"id":"s1","type":"get_state"},{"id":"c1","type":"get_commands"},{"id":"r1","type":"prompt","message":"/restart"},{"id":"s2","type":"get_state"}]'
  ```
  Exit code `0`, `extensionErrors` is `[]`, `uiRequests` contains `setTitle` with `"π - LoadCheck"` and a `notify` error mentioning TUI for `/restart`, `c1` lists `"restart"`, and `s2` still succeeds (process did not shut down).
- **Verify `questionnaire` non-TUI guard.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature extension-loading --label questionnaire \
    --with-offline-provider --provider verify-offline --model stub \
    --commands-json '[{"id":"q1","type":"prompt","message":"QUESTIONNAIRE:"}]'
  ```
  `toolUpdates` shows `questionnaire` completed and the assistant reply reports `Error: UI not available (running in non-interactive mode)`.
- **Verify shared-runtime child session loading.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature extension-loading --label child-load \
    --with-offline-provider --child-check --provider verify-offline --model stub \
    --commands-json '[{"id":"s1","type":"get_state"}]'
  ```
  `/tmp/verify-pi-custom-evidence/$RUN_ID/extension-loading/child-session.json` reports `"ok": true`, distinct `parentSessionId` and `childSessionId`, and `"runtimeErrors": []`.
- **Verify package-update banner suppression & loader test.** Run:
  ```bash
  node config/pi/scripts/isolated-test.mjs --test config/pi/extensions/pi-custom/tests/extension-load.test.cjs config/pi/extensions/pi-custom/tests/session-isolation.test.cjs
  ```
  Both suites exit `0`, confirming `DefaultPackageManager.prototype.checkForAvailableUpdates` is suppressed while active and restored after all sessions shut down.

## Gotchas

- Passing `--no-mcp` without a `mcp_servers_change` listener produces a spurious `register_mcp_server` error on hosts where `/opt/homebrew/bin/pinkyctl` or ChatGPT Computer Use is installed. Always pass `--with-offline-provider` in offline RPC/TUI drives.
- Never omit `PI_OFFLINE=1` / `--offline`; startup otherwise attempts background `pi update --extensions` when the cache lock window has expired.
