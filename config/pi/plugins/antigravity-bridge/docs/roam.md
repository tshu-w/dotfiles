# The Roam plugin

How `roam/` sits on Pi Roam 1.10.0 and 1.11.0, and what was found out about it.

## Shape

- **Server** (`roam/server.ts`): the kind `tshuw.antigravity.provider`, implementing `pi.providers.model-provider`,
  seeded in Pi. Its models are pi-ai's Google models the core has context windows for (`CONTEXT_WINDOWS` in
  `core/models.ts`: Gemini 4 Hydrogen, Neon, Carbon), mapped as the Pi extension maps them (`antigravityModel`), under
  the provider id and API `antigravity`. `authorize` gives a placeholder key (`antigravity-cli-managed`); nothing to
  sign in to or refresh. Prompt cache settings are Pi's defaults.
- **Worker** (`roam/worker.ts`, `roam/provider.ts`): `ModelProviderCode` loads a pi-ai provider with one bridge per
  conversation, keyed by Durable's provider session id. Checkpoints and `native-errors.log` are in the worker's
  directory (`<worker dir>/antigravity/`). The part's close (the worker's stop, a reload) resets every bridge, ending
  its `agy` processes; a conversation's `agy` also stops after ten minutes idle (the core's, as on Pi).
- **`agy`'s folder**: the main conversation's location when its machine is This device, else the worker's directory.
  Antigravity's own folder is `$GEMINI_HOME`, else `~/.gemini`, of the worker's environment.
- **Identity** (`roam/identity.ts`): Roam's `identity` section ("You are Pi, the agent of Pi Roam, …", where it runs and
  where its docs are) is left out whole, as on Pi, where the core drops the host's default preamble and docs; a section
  of another shape is kept whole. The docs tools stay in the tool list. It is left out before the provider compares a conversation's prompt with its last request's.

## The Pi extension's hooks on Roam

| Pi | Roam | What is lost |
| --- | --- | --- |
| `save`: the checkpoint with the session leaf it was taken at, only for a saved session | The checkpoint alone, in the conversation's state file | The leaf check: a checkpoint is still used only when its history digest matches the request's history |
| `claim`: the state file renamed away, once | The same | Nothing |
| `agent_settled` → `settle()` | After every response without tool calls | A run that ends while a tool is pending (a stop, a tool that ends the run) keeps `agy` waiting until the next request (which continues or starts over), the worker's close, or `agy`'s 3-minute MCP limit |
| `session_compact` → `rebase()` | A request starting from another compaction entry, or with another current system prompt or tools (projected as the core projects them), than the conversation's last request on this worker (the compaction entry: its first message after the system's, a user message ending in the summary inside `<summary>`, by time and text) | A compaction placed while the worker was stopped is not seen; the restored checkpoint's history check covers it. If Durable's summary wrapper changes, no compaction is seen, and a run it cut at a tool result fails ("Antigravity cannot resume from a tool result") |
| `session_tree` → `reset()` | None (Roam has no tree navigation); a request whose history no longer extends the bridge's starts over in the core | Nothing |
| The router's `isolateDisableContinuation` | A request with `disableContinuation`, or Durable's compaction (`cacheRetention: "none"` without `onPayload`, which every generation request has), runs on a temporary independent bridge | Nothing |
| A request with no session id: a temporary bridge, reset after its answer | The same, tracked and reset on close | Nothing |
| `onImport`: a notice in the UI naming what an import shortened | None | The notice |
| A request's `timeoutMs` (the prompt watchdog) | None: Roam gives no timeout, so the transport's default holds (10 minutes without activity, suspended while a tool runs) | Pi's own timeout setting |

## Where it loads

The folder sits in `~/.config/pi/plugins/`, Pi Roam's folder for its owner's own plugins: every Pi on the machine
loads it (a Pi started with `--dir` reads only its own), an edit taking effect at the next Apply. Pi loads `pi/index.ts`
from `settings.json`. A plugin of the same name installed as a source as well refuses both: remove one.

## Tests

`npm run link:roam` links `node_modules/@earendil-works/pi-roam` to an install outside the repository
(`scripts/roam-outside.mjs`, into `$XDG_CACHE_HOME/pi-roam-dev/pi-roam-<version>`); `npm run test:roam` checks the link first. Without it,
`testServer` refuses to build the plugin: an import of a built-in contract (`@earendil-works/pi-roam/v1/providers`)
resolves into the API package, and when that package lies in a `node_modules` inside the repository under test,
Chord's build takes it for a file of the linked repository, in a `node_modules` no dependency admitted ("outside the
plugin's root").

- `roam/test/server.test.ts`: the model provider kit (`modelProviderCases`) on the seeded provider; a session's agents
  list its models, defined on Antigravity's API.
- `roam/test/provider.test.ts`: the worker's provider with `agy`'s ACP connection and native usage stood in (the
  core's `connect` and `usageReader`), Antigravity's folder a temporary one: an answer, a resume after the worker
  stopped, a request with no session id, a compaction beside its conversation, a tool call outliving Durable's
  invocation, an abort, a close during requests, a continue from a tool result after each compaction (two with the same summary), thinking levels.
- `roam/test/worker.test.ts`: the worker facet loads as the server ships it.

## Found out

| Question | Answer | How |
| --- | --- | --- |
| Does the core build for a worker? | Not as it was: `core/transport.ts` read `agent.md` through `import.meta.url`, which Chord's build refuses (`pluginFile` reaches only files under `roam/`). The definition is now `core/agent.ts`, the same bytes; the MCP SDK, `node:sqlite` and `node:child_process` build and load, so nothing is `chord.external` | `worker.test.ts`, before and after |
| Does the core type-check as a plugin? | Not as it was: a parameter property in `core/bridge.ts` is refused by `erasableSyntaxOnly` (and by Node's type stripping, which runs the Roam tests); now a field | `tsc -p .`, `provider.test.ts` |
| Does Durable abort a request after its tool calls? | Yes, when the invocation ends, while `agy` waits for the results in the same prompt (the core keeps the signal bound across tool calls); the signal now aborts a request only until its response is in | `provider.test.ts` |
| Does Durable's compaction reach the conversation's bridge? | It shares the conversation's session id, asks for no caching and has no `onPayload` (a generation's request has one, also when the provider's retention is "none"); it now runs beside the conversation. Its messages are only the summary prompt, so no history is imported for it | Durable `compaction.js`; `provider.test.ts` |
| When does a compaction's summary land? | A blocking one before the next request of the run (possibly right after a tool result); a background one when the conversation is idle or at its next boundary, while the run's requests go on. Compactions may overlap, and one may be discarded as stale. So the bridge rebases when a request starts from a new compaction entry, never while a request runs | Durable `compaction.js`, `generation.js` |
| Does Roam clamp thinking levels? | No: Durable sends the agent's level as it is ("off" as none); pi-ai's built-in providers clamp it themselves, as Pi does before it asks. The provider now clamps it (`clampThinkingLevel`), so "off" on Hydrogen asks for "low" and "max" for "xhigh" | Durable `generation.js`; `provider.test.ts` |
| Does cache warming reach `agy`? | No: the models have no `promptCache` tier and cost nothing, so pi-ai's policy never warms them (the core would refuse a one-token replay) | pi-ai `cache-warming.ts` |
| Could Durable's `onRunEnd` stand in for `agent_settled`? | It exists, but only as a hook of a harness part, installed while a thing of the kind is held, and keyed by conversation, not provider session id; the response that ends a turn saves the checkpoint as well | Durable `types.d.ts`, `thing-harness.ts` |
| Does a new session's first request have its whole prompt? | Not always: in two of the dev Pi's three new sessions the main conversation's first request had no `skills` section; Durable added it in a system entry before the second request, once mid-run after a tool result. The skills part has a `ready` that should cover the first request; why it did not is not known (the harness's ready bound is 10 s). `agy` keeps the prompt a session was made with, so the core starts a new native session and imports the history: at the second request it is short. Mid-run it failed ("Antigravity cannot resume from a tool result") until the provider rebased on a change of the prompt too, so the run continues from the tool result. A hook changing the request's prompt through `onPayload` is not seen (Durable asks such hooks to check the API first; no hook knows `antigravity`'s). The Claude bridge resumes its saved session with the new prompt (`--resume` takes one) | dev Pi stores (12-23); Roam `plugins/prompt/skills-section.ts`, `skills-held.ts`; `provider.test.ts` |
| Which models does `agy` serve? | On this Mac's Pi (12-23): Hydrogen, Neon, Carbon and `gemini-helium`. Helium has no calibrated context window or thinking levels in the core, so Roam lists the three only | `~/.config/pi/models-store.json` |

## Open

- A worker that stops (a reload, a restart) while a tool runs leaves no prompt for its result: the run's next request,
  ending in that result, fails ("Antigravity cannot resume from a tool result. Send a new message to continue."), as on
  Pi after a restart. The next message continues the conversation.
- If `agy` exits while a tool runs and a compaction is placed before the tool's result is sent, `rebase()` drops
  the interrupted tool (a second reset clears it), so the request fails ("Antigravity cannot resume from a tool
  result") instead of continuing from the result. Without the compaction it fails too, with `agy`'s error. The same
  holds on Pi (`session_compact`); a fix belongs to the core and changes Pi's behaviour, so it is left for a decision.
- A live run on the Mac app's Roam: sign-in seen by the worker's `agy`, a resume after the worker's idle stop, a
  compaction in a long run, the models `agy` advertises against the fixed list.
