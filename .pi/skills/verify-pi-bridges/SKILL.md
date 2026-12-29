---
name: verify-pi-bridges
description: "Verify a change to the Antigravity or Claude Code bridge (config/pi/plugins/antigravity-bridge, config/pi/plugins/claude-bridge): offline checks plus one real history import with synthetic data. Use after editing either bridge or bumping pi-ai, before committing."
---

# Verify the Pi bridges

Each bridge runs a Pi model request through a native agent: `agy acp` for Antigravity, and the Claude Agent SDK for Claude Code. It also imports Pi's history into that agent's sessions. The tests stand in for both agents. Only a real import shows that the agent accepts what the bridge writes and that the model reads it as Pi meant.

Work in a worktree of `~/dotfiles` and run every command from its root. Do not read real sessions or logs. Do not run the root `test` (step 2) or the real import (step 4) alongside other heavy jobs. The state-machine model checks of the older layout are separate skills: `verify-antigravity-bridge` and `verify-claude-bridge`.

## 1. Set up

```bash
npm --prefix config/pi/plugins/<bridge> ci --ignore-scripts
npm --prefix config/pi/plugins/<bridge> run link:roam
npm --prefix config/pi ci --ignore-scripts
```

`link:roam` links Pi Roam from outside the repository for the Roam tests.

## 2. Offline checks

While iterating, run the changed plugin's own checks:

```bash
npm --prefix config/pi/plugins/<bridge> run check
npm --prefix config/pi/plugins/<bridge> test
```

`check` type-checks against the installed Pi, runs Biome, and runs Pi Roam's plugin check. `test` runs the Pi and Roam tests with both agents stood in.

Before committing, run `npm --prefix config/pi test`. It runs both for every plugin and extension in `config/pi`.

A failing test is a finding. Do not adjust a test until you know whether the code or the test is wrong.

`test/history-shapes.test.ts` in each bridge lists every message shape Pi defines and what that bridge's import does with it:

- An Antigravity case either imports or is refused, and a refused case states why.
- A Claude Code case must import as a session whose tool uses and results pair up.

When pi-ai changes, `check` fails in this file on any new role, block type, stop reason, or message or block field the inventory has not placed. A change to an existing field's type is not caught; read pi-ai's changes to `Message` for those. Add a case for the new shape and decide whether it imports or is refused. Never place a new shape as "not imported" just to make the check pass.

## 3. Model-facing text

If the change adds or rewords text the model or the user reads (errors, placeholders, notices), have a fresh-context agent check it. It should match the tone and terms of Pi's built-in messages and of the agent's own errors, and tell the reader what to do next. List each text as old → new for the user before committing.

## 4. One real import

Check first that both agents are ready:

- `agy models` lists `gemini-4-hydrogen`.
- `claude auth status` shows `"loggedIn": true` and a `subscriptionType`. The bridge refuses to run Claude Code without a subscription.

If either check fails, stop and report it. It is not a bridge finding.

```bash
node .pi/skills/verify-pi-bridges/scripts/real-import.mjs antigravity > /tmp/verify-pi-bridges-antigravity.json; echo "exit $?"
node .pi/skills/verify-pi-bridges/scripts/real-import.mjs claude > /tmp/verify-pi-bridges-claude.json; echo "exit $?"
```

Each command imports one synthetic history into a new native session through the bridge's own code. Antigravity uses Gemini 4 Hydrogen and Claude Code uses Claude Haiku 4.5. The script finds the plugins relative to itself.

The history holds the shapes an import changes most:

- an answer cut off
- an empty message
- text around a call
- a namespaced call
- an empty result
- a call whose arguments were not JSON
- a call in an answer cut off
- a call left without a result

The model then says what each call returned.

A run passes only when all of these hold:

- The exit code is `0`. It is `1` when the model did not answer or a session remains.
- `answer` says alpha returned "alpha", beta returned nothing, the call whose arguments were not JSON failed validation, epsilon was not executed, and gamma has no result.
- `removed` names the run's native session.
- `remaining` holds nothing but agy's log-lines entry.

An `agy conversation …` or `Claude Code project folder …` entry in `remaining` is a failure. Remove it by its ID by hand.

Quote each JSON line in the report, with pass or fail for each point. The script deletes only the sessions it recorded. For Antigravity, that is each conversation and its `brain/<id>` folder. For Claude Code, it is the project of the run's temporary folder. Let the script finish: it cleans up even when the import fails.
