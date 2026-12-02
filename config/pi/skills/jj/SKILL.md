---
name: jj
description: "Prefer Jujutsu (`jj`) for VCS operations; covers differences from Git, optional workflows, and working-copy snapshot pitfalls."
---

## Policy

Prefer jj when it is installed.

- Colocated repo (`.jj/` present): use jj.
- Plain git repo (no `.jj/`): adopt jj with `jj git init`.

## Key differences from git

- **Working copy IS a change** (`@`) — no staging area; edits mutate `@`
  automatically.
- **Two IDs**: stable **change ID** (survives rewrites, prefer this) vs
  **commit ID** (git-compatible hash, churns on rewrite).
- **Merge conflicts can be recorded in commits** and resolved later, without
  Git-style `--continue`.

## Pitfalls and non-interactive rules

- Pass `-m "<msg>"` to `jj describe`, `jj commit`, `jj squash`, and `jj split` so they never open an editor.
- Pass explicit file paths to `jj split` and `jj squash` when moving a subset of `@`; omitting them opens an interactive diff TUI or moves all of `@`.
- After `jj commit`, the committed change is usually `@-`; verify that the bookmark points to the intended change before pushing.
- **Bookmarks don't auto-advance** — you must `jj bookmark set/move` explicitly.
- Don't reach for `git` in a colocated repo; it bypasses `jj op log`.
- `jj abandon` drops a change and rebases descendants past it; it's undoable.
- `--ignore-working-copy` skips the auto-snapshot on read, but the result may
  be stale; avoid it in write workflows.

### Working-copy snapshot trap

By default, jj snapshots the working copy before a command and updates it
afterward if the command changed `@`.

- Default `jj squash` (i.e. `--from @`) pulls the *entire* `@` into the
  parent (or `--into <target>` for a non-parent destination), not just files
  you edited this session.
- `jj op restore` restores repository state and may update the working copy;
  inspect the target first with `jj --at-op=<operation ID> log`.

**Before any rewrite** (`squash`/`split`/`op restore`/`abandon` of ancestor):

1. Run `jj st` and `jj diff` to confirm the exact scope.
2. If unrelated changes exist, pass explicit paths to limit the operation.
3. After the rewrite or recovery, re-check `jj st` and `jj diff`; if the result exceeded scope, inspect `jj op log` before recovering.

## Optional workflows

- **Record intent:** Use `jj describe -m "..."` on long-lived changes to record goals and acceptance criteria; read later with `jj show`.
- **Plan a commit sequence:** Create empty described changes up front and fill them in one at a time; descendants auto-rebase.
- **Explore alternatives:** Use `jj new` for a parallel change or `jj workspace add` (not `git worktree`) for an isolated on-disk workspace.

## PR review loop

1. **Fix the description** — `jj describe -r <change> -m "<msg>"`.
2. **Amend the diff** — `jj edit <change>` and edit, or
   `jj squash --into <change>`.
3. **Move the bookmark forward** — `jj bookmark move <name> --to <change>`.
4. **Re-push** — `jj git push`.

## Looking up syntax

- `jj <cmd> --help` — flags + examples for one command
- `jj help -k <topic>` — concepts and workflows
- `jj --help` — list of commands
- Git→jj translation: <https://docs.jj-vcs.dev/latest/git-command-table/>
