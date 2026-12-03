---
name: verify-claude-bridge
description: "Verify concurrency and session-lifecycle invariants of config/pi/extensions/pi-custom/claude/bridge.ts. Use before or after editing claude/bridge.ts."
---

# Verify `claude/bridge.ts` lifecycle state machine

An explicit-state model checker in Node.js for `config/pi/extensions/pi-custom/claude/bridge.ts`.

## Coverage

This check covers `createClaudeBridge`, `start`, `release`, `exited`, `stop`, `checkpoint`, `settle`, `consume`, `reanchor`, `compact`, and `navigate` in `config/pi/extensions/pi-custom/claude/bridge.ts`. The sync commit, where `scripts/check.mjs` was last confirmed to match the code, is `66605a8`.

Check for committed or uncommitted edits since `66605a8`:

```bash
git -C ~/dotfiles diff --stat 66605a8 -- config/pi/extensions/pi-custom/claude/bridge.ts
```

## Commands

Run from `~/dotfiles`:

```bash
node .pi/skills/verify-claude-bridge/scripts/check.mjs
node .pi/skills/verify-claude-bridge/scripts/check.mjs --self-test
npm --prefix ~/dotfiles/config/pi test
```

`check.mjs` runs `full` and `dual` exhaustive searches and prints `PASS` on each mode, or `TRUNCATED` with exit code `1` if it hits the state limit. `check.mjs --self-test` mutates the model in 11 single-guard variants and prints `SELF-TEST PASS` when every variant fails its target invariant. Because `check.mjs` verifies a hand-written model, run `npm test` to test `claude/bridge.ts` through `claude.test.cjs`.

## Invariants

A tool-gap is the idle state where a query waits for tool results with `q.stream` unset. `closing` is the reference-count map of stopped queries whose CLI process has not exited yet. `reanchor` rewrites `saved` on CLI exit to the interrupted tool-gap record.

| ID | Property | Failure prevented |
|---|---|---|
| `INV1_MULTI_MAIN` | At most one `q.main` exists in `running`. | Concurrent main queries overwrite `saved` checkpoints. |
| `INV2_INPLACE_RESUME_BEFORE_EXIT` | No query starts an in-place `resume` without `fork` while an older CLI for that Claude `sessionId` is running or awaiting `exited(q)`. | Two CLI processes write to the same session JSONL file. |
| `INV2_CONCURRENT_SAME_CLAUDE_SESSION` | At most one live or exiting CLI owns any Claude `sessionId`. | Two CLI processes share a session file concurrently. |
| `INV3_FORK_STOPPED_MAIN` | A fork rebuild on config change stops only that fork, never `q.main`. | A fork config change aborts the active main session. |
| `INV4A_STALE_PRE_COMPACT_NOT_REJECTED` | After `compact()`, a pre-compaction `!owner` main-session `start()` suspended before registration fails. | A pre-compaction request spawns after compaction. |
| `INV4A_PRE_COMPACT_ZOMBIE_MAIN` | After `compact()`, no pre-compaction `start()`, including an `owner`-matched fork rebuild, registers as `q.main`. | A stale query holds `q.main` and demotes the post-compaction turn to a fork. |
| `INV4B_ZOMBIE_TOOLGAP_MAIN` | A diverged main-session request leaves no pre-divergence `q.main` in a tool-gap. | A stale main process leaks and blocks the new query from becoming `q.main`. |
| `INV4C_STALE_REANCHOR_AFTER_COMPACT` | After `compact()`, an exiting pre-compaction CLI does not overwrite `saved` in `reanchor()`. | A post-compaction turn resumes a pre-compaction tool-gap point. |
| `INV5_CLOSING_DRIFT` | `closing` matches the exact key set and counts of exiting CLIs that require tracking. | A leaked entry blocks in-place resume, or a missing entry allows concurrent in-place resume. |

## Limits

`full` bounds exploration to 3 spawned queries, 1 pending `start()`, 1 `compact()`, and 1 `navigate()`. `dual` bounds exploration to 2 spawned queries, 2 concurrent pending `start()` calls, 1 `compact()`, and 0 `navigate()`. Both modes use a finite monotone prefix tree of two turns and one diverged branch.

The model omits `disableContinuation: true` requests, disk JSONL I/O, `deliver()`, billing errors, watchdogs, and SDK `accountInfo` failures. `INV3` assumes a fork uses a distinct `request.sessionId` or matches its own `owner` in `running`. A fork that shares `options.sessionId()` without matching an `owner` is indistinguishable from a diverged main request in `bridge.ts`.

## Handling failures and drift

1. Trace the printed counterexample steps against `claude/bridge.ts`.
2. If `claude/bridge.ts` can execute that sequence, it is a real bug. Add a regression test in `config/pi/extensions/pi-custom/tests/claude.test.cjs` and fix `claude/bridge.ts`.
3. If an intentional change in `claude/bridge.ts` caused the mismatch, it is model drift. Update `scripts/check.mjs` so each transition matches one synchronous turn between `await` points, confirm `check.mjs` and `check.mjs --self-test` exit `0`, and update the sync commit here and in `scripts/check.mjs`. For larger updates, use `/maintain-formal-verification-skill`.
