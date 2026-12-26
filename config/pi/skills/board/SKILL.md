---
name: board
description: "Maintains the user's global board (`~/.config/pi/tape/memory/board.md`) and sends it as a picture in the ChatGPT app. Use when the user asks for the board or sends just \"2\", and right after dispatching work, receiving a result, or a user decision, to update it."
---

# Board

`~/.config/pi/tape/memory/board.md` is the single source of truth for what is going on, across projects; read it at the start of a session and answer progress questions from it. Only the main agent edits it (Dream does not).

## Format

- Top: `更新：YYYY-MM-DD HH:MM`, `已收批注：` with the handled card-note ids (see below), then a short maintenance note.
- One `## ` section per state, each one table `| 事 | 状态 | 备注 |`:
  - `在做` running, `排队` queued, `等用户` waiting on the user (second column: what they must do or answer), `等我` waiting on me, `今天做完` done today, `今天已定（留痕）` decisions today.
  - `状态` is plain language for the user and goes into the picture; `备注` holds internal details (who, commit IDs, agent IDs, paths) and does not.
  - Write `|` inside a cell as `\|`.
- Update it on the spot when dispatching, receiving results, or the user decides, and bump `更新：`.
- On the first update of a day, move the previous day's `今天做完` and `今天已定` rows to `board-archive.md` beside it, newest day on top. Then run `node scripts/user-errors.mjs 2` in `~/.config/pi/git/github.com/tshu-w/pi-codex-remote` (it prints method, error code, message template, and count only); when it prints lines for the previous day, add a `等我` row `远程插件昨日报错` with the counts.

## Sending the picture (user asks, or sends "2")

1. The file is kept current as things happen, so send it as it is; the user wants the picture fast. Verify first (`agent list state=running`, the latest commits of the repos involved) only in a new session or after a restart or crash, and then update the file and `更新：`.
2. Render: `node ~/.config/pi/skills/board/scripts/board.mjs` builds the HTML fragment with tabs 等你, 在做, 排队, 等我, 今天做完, 已定, and 历史 (the `做完` rows of the latest 30 days in `board-archive.md`, newest first, shown only when it has days) (opens 等你 when the user has items, else 在做), writes it to `--out <file>` or a temporary file, and prints the path.
3. Send one `message_user` with one or two sentences on what matters most (key changes, anything waiting on the user), then call `visualize(name: "board", path: <printed path>)` directly, not inside `program`, so the picture lands below the text.

## Card notes

The user can note a card in the picture. The picture saves the notes as its state, which arrives with the user's next message after a change (and may come again after a resume or compaction) in `<untrusted-input source="visualization">` as `{"path":"…/board.html","state":{"board_notes":[…]}}`; each note has `id`, `tab`, `card` (the title as shown), and `text`. Read each as the user's words about that card, skipping ids already in `已收批注：`, the newest for a card winning. Once handled, append their ids to that line (space-separated, keep the latest 50); the next picture drops those notes.
