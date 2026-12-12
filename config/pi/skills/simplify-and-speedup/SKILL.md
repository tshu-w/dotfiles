---
name: simplify-and-speedup
description: "Two-pass codebase slimming and hot-path optimization: simplify implementation without breaking contracts, then benchmark and optimize measurable hotspots with fresh-context review. Use when asked to slim, simplify, or speed up a codebase, after major milestones, or before releases; skip routine edits."
---

# Simplify and Speedup

Two-role workflow: an exploratory model breaks local-optimum inertia with ambitious targets, and a fresh-context reviewer (prefer a different model family) verifies equivalence and catches real regressions.

## Order and Scope

- **Simplify before optimizing.** Flattening indirection and removing dead weight exposes real bottlenecks and avoids optimizing code that should be deleted.
- **Never apply "cut ~50%" to tests.** Keep tests intact during refactoring; run the optional test dedup pass only afterward.

## Isolation and Guardrails

- Work in an isolated git worktree per repo. If symlinking `node_modules`, add `node_modules` (no trailing slash) to `$(git rev-parse --git-path info/exclude)` so it is never committed; handle test-script file-copy exclusions separately if needed.
- Cap parallel full-suite workers to ~1 per 3–4 CPU cores to avoid load spikes and flaky timeouts.
- For code loaded by active daemons or sessions, finish every pass (including verification skill sync and test cleanup) inside the worktree. Merge into the live checkout only in an idle window, then restart affected processes (in-process reloads may serve stale modules).

## Pass 1 — Cut ~50% Implementation Code

1. **Baseline:** Count non-test implementation lines, run full tests/typecheck, and list external contracts (tools, schemas, CLI/IPC protocols, hooks, persisted formats, exports).
2. **Explore:** Treat "cut ~50% of implementation code without breaking any functionality or contract" as an exploratory target (not a quota to game).
   - Flatten single-consumer files, wrappers, and intermediate types.
   - Replace repetitive registrations/handlers with data-driven tables and shared helpers.
   - Remove dead compatibility branches and checks for impossible states.
3. **Verify:** Re-count implementation lines and confirm full tests/typecheck pass.

## Pass 2 — Hot-Path Speedup (Hotspot Modules Only)

Skip thin wrappers dominated by external I/O or trivial regexes. Enter Pass 2 only when real workloads expose measurable local hotspots; for large repos (>5k LOC), run Pass 2 in a separate turn after Pass 1 passes.

1. **Measure first:** Fix inputs and environment, and benchmark real hot paths (startup, I/O, parsing, search, rendering, scheduling) against the Pass 1 baseline using a temporary script.
2. **Optimize structurally:** Replace subprocess glue with native APIs, add incremental/dirty-flag caching, eliminate O(N²) streaming copies or redundant parsing, and add O(1) fast paths for common inputs.
3. **Ablate and record:** Drop hacks whose complexity outweighs measured gain, record before/after timings in the commit message, and delete all scratch benchmark scripts.

## Verify-First Review and Convergence

1. **Verify against real artifacts first:** Run full tests, typecheck, and any project `verify-*` skills (end-to-end and state-machine/mutation checks).
2. **Fresh-context review:** Review the full diff against baseline strictly for real defects—behavioral regressions, broken contracts, concurrency/resource bugs, or fake benchmark wins.
3. **Convergence:** Do not cap by arbitrary round count. Fix only real, worthwhile defects with minimal changes, record rejected items with reasons, and stop once no concrete defects remain or review drifts into speculative corner cases.

## Landing

Complete steps 1–3 inside the worktree before merging:

1. Sync existing `verify-*` skills for renamed/inlined symbols, or create one for complex runtime boundaries.
2. **Optional test dedup pass:** Extract shared fixtures/helpers and remove duplicate-branch or private-detail tests without weakening contract/regression coverage; review with fresh context.
3. Rebase onto latest upstream if parallel commits landed, preserving new behavior and re-running verification.
4. Merge cleanly (squash noisy review-fix commits), remove the temporary worktree, and restart affected live processes.
