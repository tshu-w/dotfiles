# UV and jj guards

`pi-custom` intercepts `bash` tool calls to block bare `pip`, `pip3`, `poetry`, `python`, and `python3` invocations with actionable `uv` replacements while permitting `uv` commands and heredoc bodies, and appends a once-per-session `jj` preference hint to `bash` tool results when `git` is executed on a host with `jj` installed.

## Sub-features

- `uv-block-pip` blocks `pip` / `pip3` before execution and suggests `uv run --with` / `uv add`.
- `uv-block-python-venv` blocks bare `python` / `python3` and `python3 -m venv` before execution with `uv run python` / `uv venv` guidance.
- `uv-block-poetry` blocks `poetry` before execution with `uv` equivalents.
- `uv-allow-safe` permits `uv run python ...` and heredocs whose body contains `pip`/`python`.
- `jj-hint-git-only` appends the `jj git init --colocate` hint once per session context in a non-jj git repo, and does not repeat on a second `git` command.
- `jj-hint-colocated` appends the `Prefer jj commands over git` hint once per session context in a colocated jj repo.

## How to get to it (user POV)

- Ask an agent in `pi` to run a shell command via the `bash` tool (`pip install ...`, `python3 ...`, `uv run ...`, or `git status`).

## Driving it with control-pi-custom

Preconditions:

- `"$CTL" launch --run-id "$RUN_ID"` succeeded (seeding `work/git-only` and `work/jj-repo` with `"jjSeeded": true`) and `"$CTL" doctor --run-id "$RUN_ID"` reports `"healthy": true`.

- **Block `pip`, `poetry`, and `python3` and verify zero side effects.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature uv-jj-guards --label uv-block \
    --with-offline-provider --provider verify-offline --model stub \
    --commands-json '[
      {"id":"p1","type":"prompt","message":"BASH: pip install demo && touch blocked-pip.marker"},
      {"id":"p2","type":"prompt","message":"BASH: poetry add demo && touch blocked-poetry.marker"},
      {"id":"p3","type":"prompt","message":"BASH: python3 -m venv .venv"},
      {"id":"p4","type":"prompt","message":"BASH: python script.py"}
    ]'
  ```
  All four `tool_execution_end` events have `isError: true` with `uv` suggestions (`uv run --with`, `uv init`, `uv venv`, `uv run python`), and side-effect check `test ! -e /tmp/verify-pi-custom-$RUN_ID/work/blocked-pip.marker && test ! -e /tmp/verify-pi-custom-$RUN_ID/work/blocked-poetry.marker` exits `0`.
- **Allow `uv` and heredoc body containing `pip`.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature uv-jj-guards --label uv-allow \
    --with-offline-provider --provider verify-offline --model stub \
    --commands-json '[
      {"id":"p1","type":"prompt","message":"BASH: cat <<EOF\npip install ignored-inside-heredoc\nEOF"},
      {"id":"p2","type":"prompt","message":"BASH: uv --version"}
    ]'
  ```
  Both `tool_execution_end` events have `isError: false`; `p1` outputs `pip install ignored-inside-heredoc` and `p2` outputs the `uv` version.
- **Verify once-per-session `jj` hint in `work/git-only`.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature uv-jj-guards --label jj-git-only --cwd git-only \
    --with-offline-provider --provider verify-offline --model stub \
    --commands-json '[
      {"id":"g1","type":"prompt","message":"BASH: git status --short"},
      {"id":"g2","type":"prompt","message":"BASH: git rev-parse --is-inside-work-tree"}
    ]'
  ```
  The first `toolResult` message contains `[This repo is not a jj repo yet; adopt jj with \`jj git init --colocate\`, then prefer jj commands over git. Run \`jj --help\` for available commands.]`; the second `toolResult` does NOT repeat that hint.
- **Verify once-per-session `jj` hint in `work/jj-repo`.** Run:
  ```bash
  "$CTL" rpc --run-id "$RUN_ID" --feature uv-jj-guards --label jj-colocated --cwd jj-repo \
    --with-offline-provider --provider verify-offline --model stub \
    --commands-json '[
      {"id":"g1","type":"prompt","message":"BASH: git status --short"},
      {"id":"g2","type":"prompt","message":"BASH: git status --short"}
    ]'
  ```
  The first `toolResult` contains `[Prefer jj commands over git. Run \`jj --help\` for available commands.]`; the second does NOT repeat it.

## Gotchas

- `registerJjHint` disables itself if `jj` is not on `PATH` (`jjSeeded: false` in `launch` output). If `jj` is absent, report `jj-hint-*` as skipped due to missing `jj` rather than marking them passed.
- Deduplication scans `ctx.sessionManager.buildContextEntries()`, so test the second `git` call inside the same RPC session, not in a fresh process.
