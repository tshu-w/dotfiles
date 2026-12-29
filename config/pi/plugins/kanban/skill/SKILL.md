---
name: kanban
description: "Maintains the user's kanban, the Org file `~/Documents/Org/kanban.org`, and sends it as a picture in the ChatGPT app. Use when the user asks for the board or sends just \"2\", and right after dispatching work, receiving a result, or a user decision, to update it."
---

# Kanban

`~/Documents/Org/kanban.org` (title Kanban) is the single source of truth for what is going on between the user and the Agents, across projects; read it at the start of a session and answer progress questions from it. It lives in the user's Org directory and the user edits it in Emacs too: what they wrote wins. Only the main Agent runs the script; Dream does not.

## Format

- Top: `#+TODO: HOLD(h!) TODO(t!) WAIT(w!) NEXT(n!) | DONE(d!) CXLD(c!)`, `#+ARCHIVE: archive/%s_archive::`, `#+UPDATED: YYYY-MM-DD HH:MM`, and `#+HANDLED_NOTES:` with the handled card-note ids (see Card notes).
- Level-1 headings are projects, each a link `[[id:…][name]]` to its heading in `~/Documents/Org/projects.org`, then `* Others` for cards of no project, then `* Unseen` (see Card notes).
- Every card is a level-2 heading; its keyword is its column: `NEXT` waits on the user (a question), `WAIT` is with an Agent or with you (the main Agent), `TODO` is queued, `HOLD` is set aside, `DONE` finished, `CXLD` dropped. A card's id is in `:ID:` (`C<yymmdd>-<n>`); `:PROGRESS:` is plain language for the user and goes into the picture; its body holds internal details (who, commit ids, Agent ids, paths) and does not. `SCHEDULED` is the day to look again; each change of state adds a LOGBOOK line, as Org does.
- Keep it through the script, not by hand (`node ~/.config/pi/plugins/kanban/core/kanban.mjs`, which bumps `#+UPDATED:` and gives an id to cards the user added in Emacs):
  - `card add WAIT|TODO|HOLD --title "<the matter>" [--project "<heading in projects.org>"] [--progress "<plain words>"] [--note "<internal details>"] [--scheduled YYYY-MM-DD] [--agent <id or name>]` prints the new id; a project heading without an `:ID:` gets one in projects.org;
  - `card set <id> [--progress …] [--note …] [--state WAIT|TODO|HOLD] [--scheduled YYYY-MM-DD|none] [--project …] [--agent …]`, `card done <id> [--progress …]`, `card cancel <id>`, `card ack <id>`, `card list`.
- Update it on the spot when dispatching, receiving results, or the user decides.
- Keep a card short: a title of at most 16 characters and a progress of at most 24, one sentence on where it stands now; details go in `--note`, which the picture does not show.
- Every Agent you hand work to has one card, with its id or name in `--agent`; more work for that Agent goes on the same card. In the main session the kanban extension moves it: work handed out makes it `WAIT` (`TODO` while it waits for a slot); a result stamps `:RETURNED:`, which puts it under 等我. You don't move these cards yourself. A result does not finish the card: answer it by telling the user, handing out more work, changing the card (`card set`, `card done`, `ask --on`), or `card ack` when nothing more is needed.
- A topic has one card: before adding a card, find the topic's existing card (`card list`; `list` for pending questions) and change it. When a result arrives, also finish or change the cards it finishes or supersedes.
- The script archives on its own: every command first moves the cards closed before today to `~/Documents/Org/archive/kanban.org_archive`, as Org's own archiving does (`rollover` does just that).

## Decisions

- Anything the user must decide goes on a card, one matter per card with one recommendation, never inside a long message. A question is only for what the user can answer now and work cannot go on without; what waits on another result (a test, an Agent, a release) stays `WAIT` or `TODO`. What is not verified is a required field and shows before the recommendation.
- A question about an existing card goes on that card: `ask --on <card id> --ask "<what to decide, plain words>" --recommend "<your recommendation, one sentence>" --unverified "<what is not verified yet, or 无>"` turns it `NEXT`; until it is answered or withdrawn, the card keeps its place. Only for a matter with no card: `ask --title "<the matter>" [--project …] --ask … --recommend … --unverified …`.
  Every question has the same three answers, `同意建议`, `不同意`, and `再讲讲` (✓ ✗ ? in the picture); when there are alternatives, name them in the recommendation ("A; B or C also work"), and the user who wants another one picks 不同意 and says which in a note. It prints the card's id, and lists similar questions already decided or pending: do not ask again what is decided.
- A pick on a card arrives when the user taps 发送, or else only with their next message (as a card note, see below); until then, do not take the card as unanswered or ask again.
- When the user answers (a pick on the card, or in words), run `kanban.mjs answer <id> --option 同意建议|不同意|再讲讲` and/or `--text "<their words>"`, with `--ver <ver>` when the pick came with one, and `--to WAIT|TODO|HOLD|DONE` when the answer changes where the card goes (else it goes back to where it was). The question, recommendation, and answer go into the LOGBOOK. If the script says the question changed, the pick was for an older version: send the board again. `withdraw <id>` drops a question no longer needed; `list` prints the pending ones. `core/stats.mjs` counts the questions asked per day and how long each took to decide.

## Sending the picture (user asks, or sends "2")

1. Read the whole file once and fix the cards you know are stale (done, superseded, duplicated); then send it. Do not query Agents or repos for this: the user wants the picture fast. Verify first (the agent tool's list of running Agents, the latest commits of the repos involved) only in a new session or after a restart or crash, and then update the file.
2. Render: `node ~/.config/pi/plugins/kanban/core/kanban.mjs` builds the HTML fragment with tabs 等你 (NEXT), 在做 (WAIT), 等我 (a result back), 排队 (TODO, and cards whose day came), 到日子 (scheduled ahead), 以后再说 (HOLD), 今天做完 (DONE), 已定 (questions answered today), 历史 (the archived DONE cards of the latest 30 days), and 没看到 (see below), each card marked with its project (none for Others); empty tabs other than 等你 and 在做 are hidden. It opens 等你 when any card is `NEXT`, else 在做, writes it to `--out <file>` or a temporary file, and prints the path.
3. Send one message_user with one or two sentences on what matters most (key changes, anything waiting on the user), then call `visualize(name: "board", path: <printed path>)` directly, not inside `program`, so the picture lands below the text.

## Card notes

The user can note a card in the picture or pick an answer on a question. Tapping 发送 in the picture sends the unsent ones at once and starts a turn: they arrive as `{"kind":"message","source":"visualization","text":"✓ 卡名\n✗ 卡名：批注\n· 卡名：批注","structuredContent":{"board_notes":[…]}}` in `<untrusted-input source="visualization">` (the text, with long titles cut, is for show; read `board_notes`); nothing else sends. The picture also saves the notes as its state, which arrives with the user's next message after a change (and may come again after a resume or compaction) in `<untrusted-input source="visualization">` as `{"path":"…/kanban.html","state":{"board_notes":[…]}}`; each note has `id`, `tab`, `card` (the title as shown), `cardId` (the card's id, when it has one), and `text`; a note on a question also has `ref` (the card's id), `ver` (the question's version), and `choice` (the answer picked, or empty), and is answered with `kanban.mjs answer`. A note sent this way comes again with a later message in the state, same id and `"sent":true`: handle each id once. Read each as the user's words about that card, skipping ids already in `#+HANDLED_NOTES:`, the newest for a card winning. Once handled, run `kanban.mjs handled <id>…` (it keeps the latest 50); the next picture drops those notes.

A message that asks the user something and that they may have missed shows, by its first sentence, under the picture's 没看到 tab, which shows only while there are any (`* Unseen` in kanban.org; the extension adds it, and the script drops it after 24 hours). When they tap ✓, a note arrives with `seen` and the message id. Run `kanban.mjs seen <message id>` together with `handled <note id>`. If the message still matters, send it again.
