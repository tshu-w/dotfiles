---
name: board
description: "Maintains the user's global board, the Org file `~/Documents/Org/relay.org`, and sends it as a picture in the ChatGPT app. Use when the user asks for the board or sends just \"2\", and right after dispatching work, receiving a result, or a user decision, to update it."
---

# Board

`~/Documents/Org/relay.org` (title Relay) is the single source of truth for what is going on between the user and the Agents, across projects; read it at the start of a session and answer progress questions from it. It lives in the user's Org directory and opens in their Emacs as a normal Org file. Only the main agent edits it (Dream does not).

## Format

- Top: `#+title: Relay`, `#+ARCHIVE: archive/%s_archive::`, `#+UPDATED: YYYY-MM-DD HH:MM`, and `#+HANDLED_NOTES:` with the handled card-note ids (see Card notes).
- Five level-1 sections; every card is a level-2 heading in one of them, with an id in `:CARD:` and project tags (`:pd:`). A card's `:STATUS:` property is plain language for the user and goes into the picture; its body holds internal details (who, commit IDs, agent IDs, paths) and does not.
  - `* Ask`: decision cards (see Decisions). They are the only TODO entries: `NEXT` while waiting on the user, so they reach the user's agenda; `DONE` with `:DECISION:` once answered; `CXLD` when withdrawn.
  - `* Doing` running, `* Queued` queued, `* Later` waiting on me (to check again later, with an inactive `:DUE:` date that keeps it off the agenda): plain headings, no TODO keyword.
  - `* Done`: finished cards, plain headings with `:FINISHED:`.
- Keep it through the script, not by hand (`node ~/.config/pi/skills/board/scripts/board.mjs`, which bumps `#+UPDATED:`):
  - `card add Doing|Queued|Later --title "<the matter>" [--status "<plain words>"] [--note "<internal details>"] [--tag <project>]… [--due YYYY-MM-DD] [--agent <id or name>]` prints the new id;
  - `card set <id> [--status …] [--note …] [--due …] [--to Doing|Queued|Later] [--agent …]`, `card done <id> [--status …]` (moves it to Done and stamps :FINISHED:), `card ack <id>`, `card list`;
  - `withdraw <id>` for a decision card no longer needed.
- Update it on the spot when dispatching, receiving results, or the user decides.
- Keep a card short: a title of at most 16 characters and a status of at most 24, one sentence on where it stands now; details go in `--note`, which the picture does not show.
- Every Agent you hand work to has one card, with its id or name in `--agent`; more work for that Agent goes on the same card. In the main session the `board-hooks` extension moves it: work handed out puts it under Doing (Queued while it waits for a slot); a result puts it under Later. You don't move these cards yourself. A result does not finish the card: answer it by telling the user, handing out more work, changing the card (`card set`, `card done`, `ask --on`), or `card ack` when nothing more is needed.
- A topic has one card: before adding a card, find the topic's existing card (`card list`, `list`) and change or move it. When a result arrives, also finish or change the cards it finishes or supersedes.
- The script archives on its own: every command first moves the decision cards closed and the Done cards finished before today to `~/Documents/Org/archive/relay.org_archive`, as Org's own archiving does (`rollover` does just that).

## Decisions

- Anything the user must decide goes on a card, one matter per card with one recommendation, never inside a long message. A card is only for what the user can answer now and work cannot go on without; what waits on another result (a test, an Agent, a release) goes under `* Doing`. What is not verified is a required field and shows before the recommendation:
  `node ~/.config/pi/skills/board/scripts/board.mjs ask --title "<what to decide, plain words>" --recommend "<your recommendation, one sentence>" --unverified "<what is not verified yet, or 无>" [--note "<internal details>"] [--tag <project>]…`
  A decision about an existing card goes on that card, not a new one: `ask --on <card id> --recommend … --unverified … [--title …]` turns that card into the question.
  Every card has the same three answers, 同意建议, 不同意, and 再讲讲 (✓ ✗ ? in the picture); when there are alternatives, name them in the recommendation ("A; B or C also work"), and the user who wants another one picks 不同意 and says which in a note. It prints the card's id, and lists like-titled cards already decided or pending: do not ask again what is decided.
- A pick on a card arrives when the user taps 发送, or else only with their next message (as a card note, see below); until then, do not take the card as unanswered or ask again.
- When the user answers (a pick on the card, or in words), run `board.mjs answer <id> --option 同意建议|不同意|再讲讲` and/or `--text "<their words>"`; it marks the card DONE with `:DECISION:`, CLOSED, and their words in the LOGBOOK. `board.mjs list` prints the pending cards. `scripts/stats.mjs` counts the cards asked per day and how long each took to decide.

## Sending the picture (user asks, or sends "2")

1. Read the whole file once and fix the cards you know are stale (done, superseded, duplicated); then send it. Do not query Agents or repos for this: the user wants the picture fast. Verify first (`agent list state=running`, the latest commits of the repos involved) only in a new session or after a restart or crash, and then update the file and `#+UPDATED:`.
2. Render: `node ~/.config/pi/skills/board/scripts/board.mjs` builds the HTML fragment with tabs 等你 (NEXT), 在做, 排队, 等我, 今天做完 (Done), 已定 (DONE with `:DECISION:`), and 历史 (the archived Done cards of the latest 30 days, newest first, shown only when there are any) (opens 等你 when the user has items, else 在做), writes it to `--out <file>` or a temporary file, and prints the path.
3. Send one `message_user` with one or two sentences on what matters most (key changes, anything waiting on the user), then call `visualize(name: "board", path: <printed path>)` directly, not inside `program`, so the picture lands below the text.

## Card notes

The user can note a card in the picture or pick an answer on a decision card. Tapping 发送 in the picture sends the unsent ones at once and starts a turn: they arrive as `{"kind":"message","source":"visualization","text":"✓ 卡名\n✗ 卡名：批注\n· 卡名：批注","structuredContent":{"board_notes":[…]}}` in `<untrusted-input source="visualization">` (the text, with long titles cut, is for show; read `board_notes`); nothing else sends. The picture also saves the notes as its state (a note sent this way carries `"sent":true`), which arrives with the user's next message after a change (and may come again after a resume or compaction) in `<untrusted-input source="visualization">` as `{"path":"…/board.html","state":{"board_notes":[…]}}`; each note has `id`, `tab`, `card` (the title as shown), and `text`; a note on a decision card also has `ref` (its id) and `choice` (the answer picked, or empty), and is answered with `board.mjs answer`. A note sent this way comes again with a later message in the state, same id and `"sent":true`: handle each id once. Read each as the user's words about that card, skipping ids already in `#+HANDLED_NOTES:`, the newest for a card winning. Once handled, run `board.mjs handled <id>…` (it keeps the latest 50); the next picture drops those notes.

A message the user may have missed shows, by its first sentence, under the picture's 没看到 tab, which shows only while there are any (`* Unseen` in relay.org; the extension keeps it). When they tap ✓, a note arrives with `seen` and the message id. Run `board.mjs seen <message id>` together with `handled <note id>`. If the message still matters, send it again.
