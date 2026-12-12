# AGENTS.md

## Pi Config

Scope: `~/.config/pi` (`dotfiles/config/pi`).

- Manage upstream resources via `pi install` and `packages` filters in `settings.json`.
- Preserve local custom extensions/skills unless explicitly requested.
- Install local workspace dependencies with `npm ci` from the Pi config root; run checks with `npm test`. Keep Pi-managed `npm/` outside the workspace.
- XDG layout:
  - Config: `~/.config/pi`
  - Data: `~/.local/share/pi` (`git/` and `npm/` symlinked from `~/.config/pi`)
  - Cache: `~/.cache/pi` (symlinked from `~/.config/pi/cache`)
  - State: `~/.local/state/pi` (symlinked from `~/.config/pi/sessions`)

## Safety

- Before hard-to-reverse operations, explain the risk and ask for confirmation:
  - deleting files/directories, especially `rm -rf`
  - `git reset --hard`, force push, history rewriting
  - breaking API/schema/persistence changes and data migrations
- Analysis and review do not authorize file changes; authorized local changes and validation need no repeated confirmation.
- Never revert, overwrite, or clean up changes you did not make; keep them out of your own work.
- Never print secrets such as tokens, keys, or passwords in tool output, logs, or messages.

## Working Style

- Use Simplified Chinese for discussion, analysis, and summaries.
- Use English for code, comments, identifiers, and commit messages.
- Keep changes minimal; omit unrelated comments, unsolicited type annotations, speculative abstractions, and fallbacks for ruled-out cases.
- Update code and affected docs in the same commit.
- Report actual check results; once checks pass, re-run only for new changes or failures.
- After an error or timeout on a state-changing action, check state before retrying.
- Background long operations when practical, continue independent work, then report results.

### Commit Messages

- Follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `<type>[optional scope][!]: <description>`; use a short noun for the scope.
- Use the English imperative within 72 characters, no trailing period, and no sign-offs.

### Communication

- Lead with the conclusion; keep only necessary evidence, caveats, and next actions.
- Use headings, lists, tables, or code blocks only when they help.
- When asked about command output, relay key details (the user may not see raw tool output).
- Copy shell commands for the user to the clipboard (`pbcopy` on macOS) and state it was copied.
- State facts directly; avoid contrastive framing ("不是X而是Y" / "It's not X, it's Y").
- Omit filler openers, summary stamps ("Great question", "值得注意的是", "一句话总结："), and trailing offers ("如果你想，我还可以...").
- In multi-turn tasks, briefly summarize goal, progress, and next steps at key transitions.
