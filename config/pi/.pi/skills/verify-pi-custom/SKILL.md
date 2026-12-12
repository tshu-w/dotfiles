---
name: verify-pi-custom
description: "Verify the pi-custom extension bundle (config/pi/extensions/pi-custom) through the real pi CLI in isolated RPC and fullscreen TUI modes. Use before or after changing extension loading, provider routing/session isolation, Claude SDK or Antigravity ACP boundaries, UV/jj guards, or transcript rendering."
---

# Verify `pi-custom`

Drives the real `pi` binary with `config/pi/extensions/pi-custom/{index.ts,title-status.ts,questionnaire.ts}` inside an isolated scratch workspace (`/tmp/verify-pi-custom-<run-id>`) so live user config, sessions, credentials, and daemons (`pi-agents`, `pi-codex-remote`) are never touched.

Primary surfaces:
- **Headless RPC CLI (`pi --mode rpc`):** extension loading, providers, session/child isolation, bridge boundaries, and `uv`/`jj` tool guards.
- **Fullscreen TUI (`pi --tui-mode fullscreen` in an isolated POSIX PTY):** `TopBorderEditor`, custom footer, terminal title, compact `Ctrl+O` transcript cycling, and scroll-to-top pre-compaction history.

All commands below assume working directory `/Users/wangtianshu/dotfiles` and `CTL=config/pi/.pi/skills/verify-pi-custom/scripts/control-pi-custom.mjs`.

## Launch

`pi-custom` is loaded directly by short-lived `pi` processes (no persistent server). Launch typechecks `config/pi`, provisions an empty isolated workspace (`HOME`, `XDG_*`, `PI_CODING_AGENT_DIR`, `CLAUDE_CONFIG_DIR`, `GEMINI_HOME`, `PI_OFFLINE=1`), seeds a scratch `git-only` repo, a colocated `jj-repo`, and offline `models-store.json` (`antigravity/gemini-4-neon`), creates a separate evidence directory, and runs an RPC readiness probe.

```bash
RUN_ID="run-$(date +%s)"
CTL=config/pi/.pi/skills/verify-pi-custom/scripts/control-pi-custom.mjs
"$CTL" launch --run-id "$RUN_ID"
```

Ready means `launch` exits `0` with `"status": "ready"`, `"hasRestart": true`, and `"providers"` containing both `"claude-code"` and `"antigravity"`. Concurrent runs are safe when each uses a distinct `--run-id`. Always run `cleanup` after the run (including after failed iterations).

## Doctor

Read-only check answering whether this run is healthy and isolated before driving features:

```bash
"$CTL" doctor --run-id "$RUN_ID"
```

Verifies `pi` binary/version match, `pi-custom` source presence, scratch outside `$HOME`, evidence outside scratch, absence of leaked `PI_AGENTS_*`/credential env vars, and a read-only `--no-session` RPC probe with zero `extension_error` events and expected providers/commands.

## Drive

Read [`features/README.md`](features/README.md) first, then follow the matching feature file:

- **RPC session (`pi --mode rpc`):**
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature <feature-id> --with-offline-provider \
    --provider verify-offline --model stub \
    --commands-json '[{"id":"s1","type":"get_state"}]'
  ```
- **Fullscreen TUI (`pi --tui-mode fullscreen` in PTY):**
  ```bash
  "$CTL" seed-compacted-session --run-id "$RUN_ID" --session compacted-tui
  "$CTL" tui --run-id "$RUN_ID" --feature transcript-rendering --session compacted-tui \
    --with-offline-provider --provider verify-offline --model stub --name VerifyTUI \
    --steps-json '[{"type":"wait","ms":2000},{"type":"snap","label":"compact"},{"type":"key","key":"ctrl+o"},{"type":"wait","ms":400},{"type":"snap","label":"native"},{"type":"key","key":"ctrl+c"},{"type":"wait","ms":150},{"type":"key","key":"ctrl+c"}]'
  ```
- **Antigravity ACP boundary (`AGY_ACP_BIN`):**
  ```bash
  "$CTL" acp-boundary --run-id "$RUN_ID" --feature bridge-boundaries
  ```
- **Claude subscription boundary (forbidden override rejection):**
  ```bash
  "$CTL" claude-boundary --run-id "$RUN_ID" --feature bridge-boundaries \
    --override ANTHROPIC_BASE_URL=http://127.0.0.1:9
  ```
- **Unit & isolation suite (complementary):**
  ```bash
  npm --prefix config/pi test
  ```

For exhaustive state-machine checks of bridge concurrency and rebasing, use the existing `.pi/skills/verify-claude-bridge` and `.pi/skills/verify-antigravity-bridge` skills.

## Evidence

Proof artifacts are written to `/tmp/verify-pi-custom-evidence/<run-id>/<feature-id>/` (outside `/tmp/verify-pi-custom-<run-id>` so cleanup preserves them).

Proof standards:
- Drive the real `pi` binary loading `config/pi/extensions/pi-custom/*.ts`; do not claim user behavior from internal setters alone.
- Capture both the action and resulting state: RPC proofs record command, JSONL stdout, stderr, exit code, and `result.json`; TUI proofs record full raw ANSI, stripped text, and per-step snapshots before and after keystrokes.
- Verify side effects alongside output: blocked `uv` commands must not create marker files; `acp-boundary` must create isolated `agent.md` and `XDG_STATE_HOME/pi/antigravity-bridge/*.json` while leaving `~/.gemini` untouched; `claude-boundary` must leave `XDG_STATE_HOME/pi/claude-bridge/` empty.
- Boundary doubles are permitted only at external system edges: `offline-provider.ts` replaces remote LLM APIs and sinks `mcp_servers_change` under `--no-mcp`; `fake-agy-acp.mjs` stands in via production `AGY_ACP_BIN`. Confirm offline runs never touch host `$HOME` or spawn `pinkyctl`/`agy`/`claude`.

## Cleanup

Stops only still-running PIDs (`pid > 1`) explicitly recorded in `/tmp/verify-pi-custom-<run-id>/pids.log` whose command line belongs to this run (never kills by process name, never signals `-1` or negative PGIDs), removes `/tmp/verify-pi-custom-<run-id>`, and preserves `/tmp/verify-pi-custom-evidence/<run-id>`:

```bash
"$CTL" cleanup --run-id "$RUN_ID"
```

Confirm `"scratchRemoved": true`, `"evidencePreserved": true`, and check `/tmp/verify-pi-custom-evidence/<run-id>` after cleanup.

## Helpers

All shipped scripts live under `config/pi/.pi/skills/verify-pi-custom/scripts/`:

- [`scripts/control-pi-custom.mjs`](scripts/control-pi-custom.mjs) — executable driver supporting `launch`, `doctor`, `rpc`, `seed-compacted-session`, `tui`, `acp-boundary`, `claude-boundary`, and `cleanup`. Run `scripts/control-pi-custom.mjs --help` for options.
- [`scripts/fixtures/offline-provider.ts`](scripts/fixtures/offline-provider.ts) — verification-only Pi extension loaded by `--with-offline-provider`; registers `verify-offline/stub` (`BASH:`, `QUESTIONNAIRE:`, plain echo), sinks `mcp_servers_change`, and optionally runs the shared-runtime child-session check (`--child-check`).
- [`scripts/fixtures/fake-agy-acp.mjs`](scripts/fixtures/fake-agy-acp.mjs) — executable ACP JSON-RPC stdio double injected via `AGY_ACP_BIN` by `acp-boundary`; exercises HTTP MCP `401`/`200` Bearer auth, `session/request_permission`, and native SQLite usage verification.

## Maintenance

Use `/maintain-verification-skill` to update this skill and its `features/` map when `pi-custom` commands, guards, bridge boundaries, or TUI rendering change.
