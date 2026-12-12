# Transcript rendering

In fullscreen TUI mode, `pi-custom` replaces the editor top border and footer, folds tool steps and thinking into a compact `N step(s): <tools>, ctrl+o to expand` rule that cycles through three views on `Ctrl+O`, updates the terminal title, and loads pre-compaction history sections lazily when scrolling to the top.

## Sub-features

- `tui-chrome` renders `TopBorderEditor` (abbreviated cwd + session name + provider/model) and `registerFooter` (token/context stats + `(auto)`).
- `tui-title` emits the `title-status.ts` OSC window title sequence (`π - <name>`) to the terminal stream.
- `compact-cycle` starts in compact mode (`1 step: bash, ctrl+o to expand`, hiding `HIDDEN_THINKING_TEXT`, `SECRET_CMD_MARKER`, and tool output), then cycles on `Ctrl+O`: compact -> native collapsed (shows command and tail lines, hides `TOOL_LINE_1` behind `earlier lines`) -> expanded (shows `TOOL_LINE_1` through `TOOL_LINE_18`) -> compact again.
- `compaction-scroll` loads pre-compaction entries (`PRE_COMPACTION_MARKER`) when scrolling to the top of a compacted fullscreen transcript.

## How to get to it (user POV)

- Open `pi --tui-mode fullscreen --session <file> --name <title>` in a terminal.
- Press `Ctrl+O` repeatedly to cycle compact, native-collapsed, and full expanded tool output.
- Scroll up (`PageUp` / `Home` / mouse wheel) to the top of a compacted session to pull in older history.

## Driving it with control-pi-custom

Preconditions:

- `"$CTL" launch --run-id "$RUN_ID"` succeeded and `"$CTL" doctor --run-id "$RUN_ID"` reports `"healthy": true`.
- Seed the compacted session with tool steps:
  ```bash
  "$CTL" seed-compacted-session --run-id "$RUN_ID" --session compacted-tui
  ```

- **Verify chrome, title, and `Ctrl+O` 3-state transcript cycling.** Run:
  ```bash
  "$CTL" tui --run-id "$RUN_ID" --feature transcript-rendering --label ctrl-o \
    --session compacted-tui --with-offline-provider --provider verify-offline --model stub --name VerifyTUI \
    --steps-json '[
      {"type":"wait","ms":2000},
      {"type":"snap","label":"compact"},
      {"type":"key","key":"ctrl+o"},
      {"type":"wait","ms":500},
      {"type":"snap","label":"native-collapsed"},
      {"type":"key","key":"ctrl+o"},
      {"type":"wait","ms":500},
      {"type":"snap","label":"expanded"},
      {"type":"key","key":"ctrl+o"},
      {"type":"wait","ms":500},
      {"type":"snap","label":"compact-return"},
      {"type":"key","key":"ctrl+c"},
      {"type":"wait","ms":150},
      {"type":"key","key":"ctrl+c"}
    ]'
  ```
  Observable evidence under `/tmp/verify-pi-custom-evidence/$RUN_ID/transcript-rendering/`:
  - `ctrl-o-tui-full.raw.txt` contains OSC title `π - VerifyTUI`.
  - `ctrl-o-snap-compact.txt` shows `VerifyTUI`, `verify-offline/stub`, `(auto)`, `1 step: bash`, `ctrl+o to expand`, `FINAL_ASSISTANT_SUMMARY`, and does NOT contain `HIDDEN_THINKING_TEXT`, `SECRET_CMD_MARKER`, `TOOL_LINE_1`, or `TOOL_LINE_18`.
  - `ctrl-o-snap-native-collapsed.txt` reveals `SECRET_CMD_MARKER` and `earlier lines` without `1 step: bash` or `TOOL_LINE_1`.
  - `ctrl-o-snap-expanded.txt` reveals `TOOL_LINE_1` through `TOOL_LINE_18` without `earlier lines` or `ctrl+o to expand`.
  - `ctrl-o-snap-compact-return.txt` restores `1 step: bash` and hides `SECRET_CMD_MARKER`, `TOOL_LINE_1`, and `TOOL_LINE_18`.
- **Verify fullscreen scroll-to-top pre-compaction history loading.** Run:
  ```bash
  "$CTL" tui --run-id "$RUN_ID" --feature transcript-rendering --label scroll-top \
    --session compacted-tui --with-offline-provider --provider verify-offline --model stub --name ScrollTUI \
    --rows 18 --cols 100 \
    --steps-json '[
      {"type":"wait","ms":2000},
      {"type":"snap","label":"before-scroll"},
      {"type":"key","key":"pgup"},
      {"type":"wait","ms":300},
      {"type":"key","key":"pgup"},
      {"type":"wait","ms":500},
      {"type":"snap","label":"after-scroll"},
      {"type":"key","key":"ctrl+c"},
      {"type":"wait","ms":150},
      {"type":"key","key":"ctrl+c"}
    ]'
  ```
  `scroll-top-snap-before-scroll.txt` shows the compacted view without `PRE_COMPACTION_MARKER`; `scroll-top-snap-after-scroll.txt` reveals `PRE_COMPACTION_MARKER` / `PRE_COMPACTION_REPLY` (also verify exact scroll-offset math via `node config/pi/scripts/isolated-test.mjs --test config/pi/extensions/pi-custom/tests/full-transcript.test.ts config/pi/extensions/pi-custom/tests/transcript-display.test.cjs config/pi/extensions/pi-custom/tests/editor.test.cjs config/pi/extensions/pi-custom/tests/footer.test.cjs`).

## Gotchas

- `TopBorderEditor` truncates long paths to single-letter parent segments (e.g., `/p/t/verify-pi-custom-...`). Assert the session name (`VerifyTUI`) and model string rather than the full cwd path.
- Fullscreen redraws emit differential terminal updates; assert each step against its own `snap-<label>.txt` rather than searching `tui-full.clean.txt`, which accumulates prior frames.
- If the seeded session is shorter than the PTY viewport height, `scrollTop` starts at `0` and `PageUp` may not trigger an upward scroll delta; keep `--rows 18` or lower (or expand first) so the transcript overflows the viewport.
