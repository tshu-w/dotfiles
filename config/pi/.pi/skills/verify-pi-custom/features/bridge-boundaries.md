# Bridge boundaries

The `claude-code` and `antigravity` providers enforce strict runtime boundaries before touching external processes or credentials: `claude-code` refuses non-subscription API/backend overrides, and `antigravity` isolates its ACP child process (`AGY_ACP_BIN`), authenticates its local HTTP MCP listener with a per-connection Bearer token, verifies `agent.md`, gates `session/request_permission` to Pi-owned tools, and persists bridge state under `XDG_STATE_HOME`.

## Sub-features

- `claude-sub-guard` rejects `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, and custom auth headers before spawning Claude Code or creating bridge state.
- `acp-happy-path` launches `AGY_ACP_BIN`, creates isolated `agent.md`, enforces `401` unauthenticated / `200` Bearer-authenticated HTTP MCP `tools/list`, denies foreign permission requests while allowing Pi-owned tools, verifies native SQLite usage, and persists bridge state under `XDG_STATE_HOME/pi/antigravity-bridge/`.
- `acp-agent-conflict` fails closed when an existing `agent.md` differs from `AGENT_DEFINITION` without spawning `agy`.
- `bridge-state-machines` validates concurrent lifecycle, tool-gap, and rebase invariants via the dedicated formal verifiers.

## How to get to it (user POV)

- Select an `antigravity/*` model in `pi` (with `agy` or `AGY_ACP_BIN`) and send a prompt.
- Select a `claude-code/*` model in `pi` with subscription auth (or accidental API/backend override env vars).

## Driving it with control-pi-custom

Preconditions:

- `"$CTL" launch --run-id "$RUN_ID"` succeeded and `"$CTL" doctor --run-id "$RUN_ID"` reports `"healthy": true`.

- **Drive Antigravity ACP boundary end-to-end.** Run:
  ```bash
  "$CTL" acp-boundary --run-id "$RUN_ID" --feature bridge-boundaries
  ```
  Summary JSON reports:
  - `agentMdExists: true` (inside `/tmp/verify-pi-custom-$RUN_ID/gemini/config/agents/pi/agent.md`, not `~/.gemini`)
  - `trace.mcpUnauthStatus: 401`, `trace.mcpAuthStatus: 200`, non-empty `trace.mcpTools`
  - `trace.permissionForeignOutcome: "cancelled"`, `trace.permissionOwnedOutcome: "selected"`
  - `assistantStopReasons[0].stopReason === "stop"` with `"ACP_BOUNDARY_OK session=..."`
  - `bridgeStateFiles` contains one `<sha256>.json` file in isolated `XDG_STATE_HOME/pi/antigravity-bridge/`.
- **Drive Antigravity `agent.md` conflict rejection.** Run:
  ```bash
  "$CTL" acp-boundary --run-id "$RUN_ID" --feature bridge-boundaries --conflict-agent-md
  ```
  `trace` is `null` (`fake-agy-acp.mjs` was never spawned) and `assistantStopReasons[0]` reports `stopReason: "error"` with `"Existing Antigravity agent conflicts with the Pi bridge"`.
- **Drive Claude subscription-only override rejection.** Run:
  ```bash
  "$CTL" claude-boundary --run-id "$RUN_ID" --feature bridge-boundaries \
    --override ANTHROPIC_BASE_URL=http://127.0.0.1:9
  "$CTL" claude-boundary --run-id "$RUN_ID" --feature bridge-boundaries \
    --override CLAUDE_CODE_USE_BEDROCK=1
  ```
  Both runs exit `0`, report `stopReason: "error"` matching `"Claude Code billing: subscription-only provider refuses auth/backend overrides"`, and leave `claudeStateFiles: []`.
- **Verify bridge state machines and unit suites (complementary).** Run:
  ```bash
  node .pi/skills/verify-claude-bridge/scripts/check.mjs
  node .pi/skills/verify-antigravity-bridge/scripts/verify.mjs
  ```
  Both model checkers print `PASS` with exit code `0`.

## Gotchas

- `acp-boundary` requires a valid native SQLite `gen_metadata` row in `<GEMINI_HOME>/antigravity-cli/conversations/<sessionId>.db`; `fake-agy-acp.mjs` writes one automatically, so missing `usage_update` or DB mismatches fail with `"Antigravity could not verify this response. Send a new message to continue."`; the reason goes to `native-errors.log`.
- Do not drive real `claude` or `agy` against live accounts during verification; `claude-boundary` stops before CLI spawn and `acp-boundary` replaces only the external `AGY_ACP_BIN` binary.
