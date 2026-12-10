---
name: verify-antigravity-bridge
description: "Verify session-lifecycle, tool-round, and rebase invariants of the Antigravity bridge in config/pi/extensions/pi-custom/antigravity/bridge.ts and transport.ts. Use before or after editing antigravity/bridge.ts, antigravity/transport.ts, or the rebase/settle wiring in antigravity.ts."
---

# Verify the Antigravity bridge state machine

`scripts/verify.mjs` is an explicit-state BFS model checker in plain Node.js. It runs a hand-written model of `createAntigravityBridge` together with agy processes and the Pi agent loop. A transition is one synchronous run of `bridge.ts` up to its next modeled `await`, one agy event, or one Pi agent-loop step. Three async stages are merged into single steps. The import writer's `session/new`, `session/close`, and `close()` form one step before its exit. On the main connection, `session/new` or `session/resume` is one step with `session/set_model` or `session/set_config_option` and the thinking selection. Transport `close()` until the process is `stopped` is one `AgyExits` step.

## Coverage

| Code | Modeled |
|---|---|
| `antigravity/bridge.ts` | `start` (payload, interrupted/rebased tool, idle reset, reuse check, checkpoint restore, history import, `await stopping`, `session/new`/`session/resume`, `-32002` fallback and recursion, tool-gap release, prompt), `reset`, `terminal`, `emitTool`, `failContext` outcome, `streamSimple().catch`, exported `rebase` and `reset`, `settle` |
| `antigravity/transport.ts` | `session/request_permission` decision, `close()` rejecting pending requests |
| `antigravity.ts` | `session_compact` → `bridge.rebase()`, `session_tree` → `bridge.reset()`, `agent_settled` → `bridge.settle()` |

The sync commit, where `scripts/verify.mjs` was last confirmed to match the code, is `ad7fcc5`. Check for edits since then:

```bash
git -C ~/dotfiles diff --stat ad7fcc5 -- config/pi/extensions/pi-custom/antigravity config/pi/extensions/pi-custom/antigravity.ts
```

## Commands

Run from `~/dotfiles`:

```bash
node .pi/skills/verify-antigravity-bridge/scripts/verify.mjs
node .pi/skills/verify-antigravity-bridge/scripts/verify.mjs --mutations
node --test config/pi/extensions/pi-custom/tests/antigravity.test.cjs
```

`verify.mjs` exhausts every mode (about 30 s). It exits `0` only when every mode is exhaustive and its violations equal `FINDINGS` in the script, which is currently empty. It prints `PASS` for clean modes, `FINDING` for registered violations, and `FAIL` or `TRUNCATED` otherwise. `--mutations` (about 2 min) applies 19 single-guard mutations, each in a mode whose baseline has no violations. It prints `CAUGHT` only when the run is exhaustive and its violation set is exactly the target invariant. `--mode=<name> --mutate=<name>` runs one case. The model is a hand-written copy, so also run the tests to check the real code.

## Invariants

A tool gap is the state after `emitTool()` ended the Pi stream with `toolUse` while the native prompt still waits for the MCP call to return. A request is owed a rebased continuation when Pi compacted inside a healthy tool gap, and the transcript still ends with that tool result.

| ID | Property | Failure prevented |
|---|---|---|
| `INV_SINGLE_WRITER` | No `session/resume` starts, and no two agy processes stay open, for one native session while another process for it is live or exiting. | Two agy processes write to one conversation database. |
| `INV_RESUME_FALLBACK` | A `-32002` from a checkpoint resume rebuilds the session from Pi history. Any other resume error surfaces without an import. | A lost native session fails the turn, or a transient error silently replaces the session. |
| `INV_NO_ORPHAN_AGY` | Every live or starting agy process is `connection` or is held by a suspended `start()`. | An agy process nobody can close. |
| `INV_CONFIG_MATCH` | Every prompt or tool-result release goes to a process opened with the request's `configuration` and `selection`. | A turn runs with a stale system prompt, tools, model, or thinking level. |
| `INV_STREAM_CONVERGES` | When no step is enabled, Pi is idle and no `start()` is suspended. | A Pi request stream never ends. |
| `INV_NO_RETRY_AFTER_TOOL` | A request that continues a delivered tool round, without a rebased continuation, never fails with a retryable or overflow error. | Pi retries a native turn whose tool already had side effects. |
| `INV_REBASE_CONTINUES` | An owed request sends `"Continue from the tool result above."` to the session it just imported. | A compaction inside a tool round strands the turn at its tool result. |
| `INV_TREE_CLEARS_REBASE` | After `session_tree`, `rebasedTool` is unset. | A rebased continuation from one branch carries into another. |
| `INV_PROMPT_INPUT` | `"Continue from the tool result above."` is sent only when the transcript ends with a tool result. | A stale `rebasedTool` replaces the user's new message. |
| `INV_CALLBACK_SETTLED` | A parked MCP call exists only while its connection's turn is prompting and its tool is in `tools`, and it is released at most once. | An agy tool call hangs after its turn ended, or receives the wrong result. |
| `INV_PERMISSION` | Every allowed `session/request_permission` names a Pi-owned tool and the `sessionId` of the connection's `session/prompt` in flight. | agy runs a tool outside an active Pi turn. |

## Fixed findings

`rebase2` found this bug in `0d83f64`, resolved in `ad7fcc5`. The `rebase-drops-kept-tool` and `tree-navigation-rebases` mutations restore the old behavior. Counterexample: agy delivers tool `x`, and Pi compacts inside the tool round (`rebase()` sets `rebasedTool = x`). The first rebased prompt fails, and Pi compacts again before retrying. Two paths lead there. A context-overflow failure triggers overflow recovery (`_checkCompaction` → `_runAutoCompaction("overflow", true)`). Under a virtual model selection, a retryable failure such as `529` meets the threshold check in `prepareRequest` before the retry. The second `rebase()` runs `reset()` with no pending tool, so `rebasedTool = interruptedTool?.id` becomes `undefined`. The retry, whose tail is still `R:x`, fails with "Antigravity cannot resume from a tool result. Send a new message to continue." The fix sets `rebasedTool = interruptedTool?.id ?? rebasedTool` in `rebase()`. Because `antigravity.ts` used to route `session_tree` to `rebase()` as well, `session_tree` now calls `bridge.reset()`. Regression tests in `antigravity.test.cjs`: "a second compaction before the rebased continuation succeeds keeps continuing from the tool result" and "tree navigation drops the rebased continuation that compaction keeps".

## Limits

| Mode | Bounds |
|---|---|
| `lifecycle` | fresh start, 2 user turns, 1 tool, 1 prompt failure, 1 crash, 1 abort, 1 resume error, 1 model change, 1 prompt/tool-set change, 1 retry |
| `restored` | checkpoint restored while its old agy is still exiting, 2 user turns, 1 tool, 1 failure, 1 crash, 1 abort, 1 resume error, 1 model change, 1 retry |
| `toolround` | fresh start, 2 user turns, 2 tools, 1 failure, 1 abort, 1 compaction, 1 retry |
| `tree` | fresh start, 2 user turns, 1 tool, 1 abort, 1 compaction, 1 `session_tree` to the root or the last tool result |
| `rebase2` | fresh start, 1 user turn, 1 tool, 2 failures, 2 compactions, 2 retries |

The model omits steering (`handingOver`, `holdingTools`, `steerEpoch`), parallel tool calls, the `update()` queue and provider hooks, native usage accounting and its integrity details (a context failure is one overflow outcome), prompt chunking, admission estimates, `claim`/`save` across Pi processes, `onPayload` failures, and watchdogs. `session_tree` is modeled only while Pi is idle, not during a run. Pi compacts only when the transcript ends with a tool result. The import writer and agy processes are abstract. `prepareHistory` validation is not covered; it always succeeds, and so do the filesystem checks and `writeHistory`.

## Handling failures and drift

1. Read the numbered steps and map each to its branch in `bridge.ts`. Step labels name the resumed `await` or merged stage (`StartAfterPayload`, `ImportOpened`, `ImportSessionNew`, `ImportWriterExited`, `StoppingSettled`, `AgyOpened`, `SessionOk`, `FallbackAgyExited`), or the external event (`Agy*`, `Pi*`).
2. If `bridge.ts` can run that sequence, it is a real bug. Reproduce it with the `harness`/`importFixture` helpers in `config/pi/extensions/pi-custom/tests/antigravity.test.cjs`, then fix the code or register it in `FINDINGS` and this file. Never weaken an invariant to make a run pass.
3. If an intentional code change caused the mismatch, it is model drift. Update `scripts/verify.mjs` so each transition still matches one synchronous run up to a modeled `await`, and list any newly merged async stage here and in the script header. Keep every mutation `CAUGHT`, and add a mutation for each new guard. Move the sync commit here and in the script header only after both commands pass and the model matches the code at the new commit. For larger updates, use `/maintain-formal-verification-skill`.
