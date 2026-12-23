# The Roam plugin

How `roam/` sits on Pi Roam 1.10.0 and 1.11.0, and what was found out about it.

## Shape

- **Server** (`roam/server.ts`): the kind `tshuw.claude.provider`, implementing `pi.providers.model-provider`, seeded
  in Pi. Its models are pi-ai's Anthropic models as `core/models.ts` maps them (the Pi extension's list), under the
  provider id and API `claude-code`. `authorize` gives a placeholder key; nothing to sign in to or refresh. Prompt
  cache settings are Pi's defaults: a warming request comes with `disableContinuation`, which the bridge runs as a
  side request, as in Pi.
- **Worker** (`roam/worker.ts`, `roam/provider.ts`): `ModelProviderCode` loads a pi-ai provider with one bridge per
  conversation, keyed by Durable's provider session id; the other conversations' points are its fork sources. State
  is in the worker's directory (`<worker dir>/claude-code/`). The part's close (the worker's stop, a reload) resets
  every bridge, ending its Claude Code processes.
- **Claude Code's folder**: the session's location when its machine is This device, else the worker's directory.

## Where it loads

The folder sits in `~/.config/pi/plugins/`, Pi Roam's folder for its owner's own plugins: every Pi on the machine
loads it (a Pi started with `--dir` reads only its own), an edit taking effect at the next Apply. Pi loads `pi/index.ts`
from `settings.json`. A plugin of the same name installed as a source as well refuses both: remove one.

## Tests

`npm run link:roam` links `node_modules/@earendil-works/pi-roam` to an install outside the repository
(`scripts/roam-outside.mjs`, into `$XDG_CACHE_HOME/pi-roam-dev/pi-roam-<version>`); `npm run test:roam` checks the link first. Without it, `testServer` refuses to build the plugin: an
import of a built-in contract (`@earendil-works/pi-roam/v1/providers`) resolves into the API package, and when that
package lies in a `node_modules` inside the repository under test, Chord's build takes it for a file of the linked
repository, in a `node_modules` no dependency admitted ("outside the plugin's root"). A Pi running from its own
install builds the same plugin fine.

- `roam/test/server.test.ts`: the model provider kit (`modelProviderCases`) on the seeded provider; a session's agents
  list its models, defined on Claude Code's API.
- `roam/test/provider.test.ts`: the worker's provider with the Agent SDK stood in: an answer, a resume after the
  worker stopped, a fork from another conversation, a request with no session id, a close during a request.
- `roam/test/worker.test.ts`: the worker facet loads as the server ships it (the Agent SDK external).

## Found out

| Question | Answer | How |
| --- | --- | --- |
| Can a provider with no credential skip sign-in? | Yes: seeded, `authorize` answers a placeholder, `signInAgain` refused; the kit passes | `server.test.ts` |
| Does the worker give each conversation its own session id? | Yes: Durable's `ensureProviderSessionId` keeps one per conversation (subagents and forks included), so each has a bridge | Durable source; a live run with subagents is M4 |
| Does the bridge survive the worker's idle stop? | Yes: after the worker stopped (5 minutes with no page open; an open page keeps it), the next answer resumed the same Claude Code session, its prompt cache read 99% | `provider.test.ts`; live, Haiku 4.5, 12-23 |
| Can the worker start Claude Code? | Yes, with the Agent SDK as `chord.external` (it reads `import.meta.url`, which the build refuses) | `worker.test.ts`; live, 12-23 |
| Can the plugin's own pi-ai copy mix with the host's? | Yes: the worker facet bundles pi-ai 1.11.0 for the core, and its streams reach Durable | live, 12-23 |
| Does it run on Pi Roam 1.10.0 (the Mac app's)? | Yes: its API files (`src/`, `plugins/`), Chord and Durable are the same as 1.11.0's; pi-ai differs in request code and model data only. The peer range is `^1.10.0`; the Roam tests pass on the app's package | `diff -rq`; `test:roam` against the app's package |
| Where does Claude Code run? | The main conversation's location on This device (its own, else the session's); a conversation with a location of its own still gets the session's (a request names no conversation) | `worker.ts` |
| Does cache warming reach Claude Code? | Yes, as a side request, as in Pi. pi-ai keeps budget-thinking models from warming on `anthropic-messages` only, so a thinking Haiku 4.5 could warm with a thinking budget; with Claude Code's one-hour tier a refresh is due after 54 minutes, past the idle limit (30), so only a run waiting that long on one tool warms | pi-ai `cache-warming.ts` |


## Against Pi

Where the bridge on Roam differs from the bridge on Pi (Sol's audit, 12-23), and what was done:

- **Fixed in `roam/provider.ts`** (`asRequest`): Durable aborts a request's signal when its invocation ends, also after
  a response with tool calls while Claude Code waits for their results; the signal now aborts a request only until its
  response is in, as Pi's run signal. Durable's compaction shares the conversation's session id (no caching, no
  `onPayload`); it now runs beside the conversation, never replacing its resume point. Roam may ask for a thinking
  level the model lacks ("off" on a model that always thinks); it is clamped to the model's levels, as Pi does.
- **Same as Pi, kept:** tool names (`mcp__pi__*`; code mode's script names untouched), Roam's `<sender/>`, `<chat>`,
  subagent reports and summaries passed as text, thinking replay, retries, resume and fork, warming, the dollar
  cost (API prices, also on a subscription), a subagent's tool allowlist (only its tools reach Claude Code).
- **Identity** (`roam/identity.ts`): Roam's prompt has no Pi `preamble` to drop; its `identity` section opens with
  "You are Pi, the agent of Pi Roam, …". As on Pi, where the core drops the host's identity line, that sentence is
  left out (the next one, "Pi also names …", becomes "Pi names …") and the facts after it stay; a section of another
  shape is kept whole.
- **Open:** Prompt updates sent as
  `<system-reminder>` (models with mid-conversation system messages) keep Pi's tool names (a gap on Pi too). A context
  window stop is an answer cut at `length`, which Roam commits as it is (Pi recovers it). Pi gives each request a
  timeout, Roam none, so the bridge's silence watchdog is off. A fork after a worker restart imports its history
  instead of forking the parent's Claude Code session. A conversation with a location of its own runs Claude Code at
  the main conversation's. A Stop after a response with tool calls leaves Claude Code waiting (no quota spent) until
  the conversation's next request or the worker's stop; Pi ends it at once.
