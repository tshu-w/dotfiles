---
name: second-brain
description: Records and looks up the user's personal to-dos, references, and notes in their second brain, the Org files under ~/Documents/Org (inbox, projects, someday, tickler, note). Use when the user mentions something to do, remember, or read or watch later, shares or praises an article, paper, or link worth keeping, wants a note or list captured or updated, asks about their own plans, notes, or past decisions, or asks for a personal weekly, monthly, or annual review.
---

# Second Brain

The user's second brain lives in Org files under `~/Documents/Org`: a GTD system for what to do and a knowledge base for what they know.

## Layout

- `inbox.org`: capture point for new to-dos and read-or-watch-later items.
- `projects.org`: active work under five Areas (Health, Finances, Career, Relationships, Life). Each Area holds long-running Systems and one-off projects.
- `someday.org`: Wish List, Reading List, Watching List, Long-term Goals.
- `tickler.org`: recurring reminders; beorg notifies the phone.
- `log.org`: datetree log written by Emacs.
- `note/`: topic notes, personal profiles, and lists; `note/refs/`: one note per external source; `note/review.org`: review questions.

The user curates `projects.org`, `someday.org`, `tickler.org`, and `log.org`; edit them only when asked. You maintain `inbox.org` and `note/`.

## Capture a to-do

Append a heading to the end of `inbox.org`:

```org
* TODO Withdraw housing fund
Context or link, if any.
```

A book, show, or article for later goes there too; the user files it into `someday.org`.

## Save a reference

Read the source, then create `note/refs/<kebab-case-title>.org`, or update the note that already has the same source:

```org
:PROPERTIES:
:ID:       <uuidgen output>
:ROAM_REFS: https://example.com/post
:END:
#+title: Post Title
#+date: <2026-12-03 Thu>

What the user would want to find later: summary, key points, or quotes.
```

## Write or update a note

Prefer updating an existing note in `note/`. A new one is `note/<kebab-case-topic>.org` with the same header minus `:ROAM_REFS:`. Link notes with `[[id:<ID>][Title]]`, never `file:` links.

## Look something up

Before answering about the user's own plans, knowledge, or past decisions, search `inbox.org`, `projects.org`, `someday.org`, `tickler.org`, and `note/` with `rg`; check `log.org` and the archives only for older history. Cite the file you used.

## Conventions

- TODO keywords: `TODO`, `NEXT`, `HOLD`; done: `DONE`, `CXLD`. State changes go in `:LOGBOOK:` in the format the file already uses.
- After writing, tell the user the file and heading.
