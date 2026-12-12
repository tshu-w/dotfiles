# `pi-custom` verification map

Maintained source for verifying user-facing behavior of `config/pi/extensions/pi-custom`. Read this index before driving `pi`, then follow the matching feature file.

## Baseline preconditions

- Working directory is `/Users/wangtianshu/dotfiles`.
- `CTL=config/pi/.pi/skills/verify-pi-custom/scripts/control-pi-custom.mjs`.
- Initialize a unique run via `"$CTL" launch --run-id "$RUN_ID"` (typechecks `config/pi`, provisions `/tmp/verify-pi-custom-$RUN_ID` and `/tmp/verify-pi-custom-evidence/$RUN_ID`, seeds `work/git-only`, `work/jj-repo`, and offline `models-store.json`).
- Run `"$CTL" doctor --run-id "$RUN_ID"` and require `"healthy": true`.
- Never drive the user's live `~/.config/pi`, `~/.local/state/pi`, `~/.gemini`, `~/.claude`, or running `pi-agents` / `pi-codex-remote` daemons.

## Driving conventions

- Run every recipe against the isolated run created by `launch`.
- Keep commands, JSON payloads, and flags literal.
- Drive headless behavior through `"$CTL" rpc`, `"$CTL" acp-boundary`, and `"$CTL" claude-boundary`.
- Drive interactive rendering through `"$CTL" tui` (isolated POSIX PTY; `tmux` is not required).
- Always run `"$CTL" cleanup --run-id "$RUN_ID"` when done; cleanup removes scratch state and retains `/tmp/verify-pi-custom-evidence/$RUN_ID`.

## Proof and skip reporting

- Capture both action and resulting state (RPC request + response/events; TUI snapshots before and after keystrokes).
- Verify side effects on disk (no marker file written by blocked commands; isolated bridge state and `agent.md` created only under `/tmp/verify-pi-custom-$RUN_ID`).
- Store artifacts under `/tmp/verify-pi-custom-evidence/$RUN_ID/<feature-id>/`.
- Report any unreachable path with the attempted command and unmet precondition; never mark an unexercised entry point as verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by exactly four H2 sections in order:

1. `Sub-features` — short IDs with one line per behavior.
2. `How to get to it (user POV)` — every user entry point.
3. `Driving it with control-pi-custom` — starts with `Preconditions:` and pairs each user action with an exact command and observable result.
4. `Gotchas` — traps that waste or invalidate a run.

## Features

- [Extension loading](./extension-loading.md) covers loading `index.ts`, `title-status.ts`, and `questionnaire.ts`, `/restart` & `questionnaire` non-TUI guards, and shared-runtime child sessions.
- [Provider routing and session isolation](./provider-routing-isolation.md) covers `claude-code` and `antigravity` registration, `openai-responses` verbosity hook, per-session routing, and non-TUI hook isolation.
- [Bridge boundaries](./bridge-boundaries.md) covers Antigravity `AGY_ACP_BIN` transport/HTTP-MCP/`agent.md` boundaries, Claude subscription-only env guards, and state-machine model checkers.
- [UV and jj guards](./uv-jj-guards.md) covers blocking `pip`/`poetry`/`python` bash calls, allowing `uv` and heredocs, and once-per-session `jj` hints on `git` calls.
- [Transcript rendering](./transcript-rendering.md) covers fullscreen `TopBorderEditor`, custom footer, `title-status`, `Ctrl+O` compact transcript cycling, and scroll-to-top pre-compaction history.
