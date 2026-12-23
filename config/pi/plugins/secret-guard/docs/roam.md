# The Roam plugin

How `roam/` sits on Pi Roam 1.10.0 and 1.11.0, and what was found out about it.

## Shape

- **Worker only** (`roam/worker.ts`, `roam/guard.ts`): one Durable extension, `tshuw.guard.secret-guard`, contributed to
  `HarnessPlugins`, so every session's worker installs it and every conversation selects it (subagents included). No
  kind, no seeded thing, no server facet: the guard is on while the plugin is on (the Plugins page turns it off).
- **`beforeTool`** blocks a call whose arguments name a credential path (`core/guard.ts`, the Pi extension's list):
  `read`, `write` and `edit` by `path` (a `file://` URL's path, backslashes as separators); `bash` by `command`;
  `powershell` by `command`, its backslashes taken as path separators; the terminal tools' `open` by `command` and
  their `send` by its `keys` joined, read both ways (a terminal may run either shell). The model, or the
  script, gets Durable's "Tool call blocked: …" with the reason.
- **`afterTool`** scrubs every result before Durable commits it, with the Pi extension's rules by tool (a `read` of a
  config-like file gets the field rules, any other `read` only the always-on ones, every other tool environment
  assignments too): its text output, every string and key of its structured output (so a schema tool's value keeps its
  schema) and its diagnostics' messages, never an image block's data; a field with nothing to scrub is returned as the
  same object. A changed result gets a `warn` diagnostic `secret_redacted` before its own (the transcript reads how a
  call ended from its last one), which Durable renders after the output in `<harness>`, so a cut output keeps it.
  Durable skips the hooks only for a call cut off past its restart limit (or in an abort's last attempt): that result,
  built from the call's progress, is not scrubbed. Code mode doesn't pass on a nested call's diagnostics, so a script's
  result whose text holds `[REDACTED]` gets the notice too.

## Where it loads

The folder sits in `~/.config/pi/plugins/`, Pi Roam's folder for its owner's own plugins: every Pi on the machine
loads it (a Pi started with `--dir` reads only its own), an edit taking effect at the next Apply. Pi loads `pi/index.ts`
from `settings.json`. A plugin of the same name installed as a source as well refuses both: remove one.

## Tests

`npm run link:roam` links `node_modules/@earendil-works/pi-roam` to an install outside the repository
(`scripts/roam-outside.mjs`, into `$XDG_CACHE_HOME/pi-roam-dev/pi-roam-<version>`); `npm run test:roam` checks the link first (the sibling
bridges' docs/roam.md say why: Chord refuses a built-in contract's file in a `node_modules` inside the repository).

- `roam/test/guard.test.ts`: the hooks' decisions alone: each tool's target (a PowerShell path, `file://` URLs), a
  result scrubbed (text, structured output and its keys, diagnostics; images kept), a clean field kept as the same
  object, a script's result passing on a redaction, a clean result left alone.
- `roam/test/worker.test.ts`: `testHarness` with a faux model, the coding tools on This device in the test's home with
  fixtures there, and `test/roam-fixture` (two always-installed tools: one with a structured output schema, the shape of
  an MCP tool's; one without, printing as running output): the model's calls blocked and redacted, a cut output keeping
  the notice, a clean result unchanged, and a code mode script whose nested `read`, `bash` and fixture calls (both) come
  back redacted with the notice passed on, whose blocked `read` throws, and a script's own return value redacted.

## Found out

| Question | Answer | How |
| --- | --- | --- |
| How does a plugin's hook reach every session? | `self.contribute(HarnessPlugins, [defineExtension({ name, hooks })])` from the worker facet: always installed, selected by every conversation (the harness's selection is every installed extension but other conversations' reply extensions). A kind's part `hooks` would apply only while a thing of the kind is held, which a per-place switch would need | harness.md "Hooks while held"; `harness/contract.worker.ts`, `harness/settings.ts`; `worker.test.ts` |
| Can a hook rewrite every tool's result? | Yes: Durable's `afterTool` runs on every result the tool task writes, model-issued and nested, before the commit, the retained output already filled in; harness-written errors (blocked, unavailable, interrupted) too | Durable `harness/tool.js` (`finalResult`, `afterHarnessResult`); `worker.test.ts` |
| Does a script see the redacted value? | Yes: a nested call's `structuredOutput` is the output after `afterTool` (a schema-less tool) or the hook's structured output (a schema tool, validated after the hook); the code mode call's own result is redacted again | `worker.test.ts` |
| Can `beforeTool` block a script's calls? | Yes: nested calls pass the same hook (`call.parent` set); the script's `await` throws with the reason | `worker.test.ts` |
| `afterTool` or `wrapTool`? | `afterTool`: `wrapTool` wraps one tool by name, so MCP tools and tools arriving later would escape it | Durable `define.d.ts` |
| Where does the notice go? | A diagnostic: Durable bounds the output after the hooks, joining its text items, so a notice as a last text item could be cut (bash keeps the tail, read the head); diagnostics are rendered after the output, uncut | Durable `boundContent`, `renderDiagnostics`; `worker.test.ts` "keeps the notice when the output is cut" |

## Against Pi

- **Same:** the credential paths and their matching, the redaction rules and which tool gets which, the notice's words
  (Pi's in brackets).
- **Different, on purpose:** Pi drops a result's structured content when it holds a secret; Roam scrubs its strings and
  keys, since a nested call of a schema tool without its value would fail. The notice is a diagnostic, not a text item.
  The tool names are Roam's: no `grep` (Roam has none); `powershell` and the terminal tools' `open` and `send` besides.
  A file tool's path is matched as Durable opens a `file://` URL and with backslashes as separators (a remote Windows
  machine's).
- **Pi only:** a structured value whose secret shows only in its JSON (a field key of a config-like `read`) is caught on
  Pi by scanning the content's JSON. Roam's `read` gives its text as its structured output, scrubbed by the same rules
  as its output.


## Open

- A script that reads a file, changes it and writes it back writes `[REDACTED]` in place of the secrets: no model reads
  the notice in between. Blocking a `write` or `edit` of a config-like file whose new text holds `[REDACTED]` was
  decided against (12-23).
- A JSON value whose escaped double quote comes before an apostrophe (`"abcdef\"x's"`) is cut at the escape, as
  before: the strict rules, which run first, take an escaped quote as the end.
- A hook that throws is reported and skipped (Durable), so a failure in the scrubbing lets that result through.
- Once a result's text is scrubbed, Durable no longer adds its own "Output truncated" warning for that output (it keeps
  it only while the hooks return the output it gave them); bash still names its full output's file.
- A result's `details` (what its card shows, an edit's diff with its context lines) are kept as they are: the model
  never gets them, and on Pi they aren't scrubbed either.
- Two structured keys that both scrub to `[REDACTED]` become one; the value of the first is lost.
- Each text item is scrubbed on its own (as on Pi): a secret split across two items of one result is missed.
- A command's output shown live while it runs is Durable's progress, committed before `afterTool`; whether the
  transcript keeps showing it after the redacted result lands needs a live look. Bash's full output spilled to a file
  past its limits is raw on disk, and a `read` of it gets only the always-on rules (the same on Pi).
- MCP tools were stood in by a fixture tool with an output schema; a real MCP server's tool takes the same task and
  hooks. A schema that bounds a string's length or pattern could refuse `[REDACTED]`: the nested call then fails
  (`invalid_structured_output`), nothing leaks. A text resource an MCP tool returns as a `blob` reaches the model
  decoded but stays base64 in a script's structured value, which no rule reads.
