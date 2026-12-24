---
name: board
description: "Maintains the user's global board (`~/.config/pi/tape/memory/board.md`) and sends it as a picture in the ChatGPT app. Use when the user asks for the board or sends just \"2\", and right after dispatching work, receiving a result, or a user decision, to update it."
---

# Board

`~/.config/pi/tape/memory/board.md` is the single source of truth for what is going on, across projects; read it at the start of a session and answer progress questions from it. Only the main agent edits it (Dream does not).

## Format

- Top: `更新：YYYY-MM-DD HH:MM`, then a short maintenance note.
- One `## ` section per state, each one table `| 事 | 状态 | 备注 |`:
  - `在做` running, `排队` queued, `等用户` waiting on the user (second column: what they must do or answer), `等我` waiting on me, `今天做完` done today, `今天已定（留痕）` decisions today.
  - `状态` is plain language for the user and goes into the picture; `备注` holds internal details (who, commit IDs, agent IDs, paths) and does not.
  - Write `|` inside a cell as `\|`.
- Update it on the spot when dispatching, receiving results, or the user decides, and bump `更新：`.

## Sending the picture (user asks, or sends "2")

1. Verify first: `agent list state=running`, the latest commits of the repos involved, and daemon log lines about items in progress; update the file and `更新：`.
2. Render: `node ~/.config/pi/skills/board/scripts/board.mjs` builds the HTML fragment with tabs 等你, 在做, 排队, 等我, 今天做完 (opens 等你 when the user has items, else 在做), writes it to `--out <file>` or a temporary file, and prints the path.
3. Show it. Transitional, until `visualize` takes a path: run the script with `--thread "$PI_SESSION_ID"` (a UUIDv7) instead; it writes `board.html` into this thread's visualization folder and prints `::codex-inline-vis{file="board.html"}`. Send one `message_user`: one or two sentences on what matters most (key changes, anything waiting on the user), ending with that marker line in the same message.
   Once `visualize` takes a path, replace this step with: `message_user` with the one or two sentences, then call `visualize(name: "board", path: <printed path>)`.
