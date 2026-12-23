# The Roam plugin

How `roam/` sits on Pi Roam 1.10.0 and 1.11.0, and what was found out about it.

## Shape

- **The kind** (`roam/contract.ts`): `tshuw.web.tools`, a tool switches kind (`toolSwitches`, one of the agent tools,
  seeded in Pi as "Web"), one switch per tool. A place hides it or overrides it as every agent tools thing.
- **Server** (`roam/server.ts`): the switches (`serveToolSwitches`), and the providers' keys. A key's value is kept in
  Secrets for Pi's seeded web tools thing (found with `OneThing`; nobody removes it), its opaque token in the plugin's
  own document; writes go one at a time, a new value put before its token replaces the old one, whose secret is then
  removed. A secret a write left behind (a call cancelled between the put and the document's change, a removal that
  failed) goes when the store opens next (`Secrets.keepOnly` with the document's tokens), before it takes a write.
  `WebKeys` (owners only, `admitOwner`) says which keys are kept here and where each comes from, which providers'
  keys come from the environment, and sets or removes one (a key typed as it is: printable ASCII without spaces; or
  a reference); `CallKeys` (a session's worker only) answers the keys one call of `search` (all four) or `fetch`
  (Exa's and Jina's) may use, each resolved at the ask ("Where the keys live"). A value the Pi can't read (a restore
  without the vault's key) counts as none kept here.
- **Worker** (`roam/worker.ts`): the core runs here. `tshuw__web__tools__search` and `tshuw__web__tools__fetch`, behind
  code mode, each while its switch is on (`switchedTools`), beside the kind's own `make`, `config` and `switch`
  (`switchesTools`). A call that asks a service takes the keys from `CallKeys` then and lets them go with the call; a
  fetch answered from a conversation's fetched copy asks for none. The fetched copies live with the worker facet.
- **Page** (`roam/web.tsx`, `roam/keys.tsx`): the switches (`switchesPage`), then, for an owner, a row per provider
  ("Set here", "Set here: from $NAME", "Set here: from a command", "From the environment (EXA_API_KEY)" or "Not
  set") opening a sheet to type a key or a reference, or remove it. What is typed goes to the server once and is never
  shown again.

## Where the keys live

| Question | Answer |
| --- | --- |
| Where are they kept? | In Secrets on the server, bound to Pi's web tools thing; the plugin's document keeps only the tokens and where each key comes from (`key`, the variables' names, or `command`: never a value or a command's text) |
| Who sets them? | An owner, in the Web thing's Settings (`WebKeys`, owners only): the key, or a reference as a model provider's key value takes it, `"$NAME"` / `"${NAME}"` (a variable of the login shell) or `"!command"` (its output) |
| When is a reference resolved? | On the server at each `CallKeys` call, never kept resolved: variables as the shell environment plugin last read them (the store follows the names its references read, as the model providers' variables follow theirs), a command run for the call (10 s, output 64 KiB, stderr dropped), every wait of the call within 15 s. The providers resolve side by side, one provider's resolutions one at a time (as a model provider's requests take turns; a call that stops waiting leaves the turns as they were), a key changed meanwhile stopped (its command killed) and read once more from the newest, also when another provider's key was still being read; one that fails is that provider's problem in the answer (`problems`, words naming no value or command), and the core skips that provider, saying why when no other answers |
| And a key not set here? | The login shell's variable Pi's extension reads (`KEY_VARIABLES`: `EXA_API_KEY`, `PARALLEL_API_KEY`, `JINA_API_KEY`, `TAVILY_API_KEY`), followed by the same store, read at each call; unset, or while the shell's variables can't be read, none (the keyless providers answer). A key set here wins. `WebKeys.environment` lists the providers whose key comes from it (no value), for Settings' "From the environment (EXA_API_KEY)" |
| How does the server read the login shell? | The shell environment plugin (`pi.shell-env`, `ShellEnv`): server code names variables through the `ShellVariableFollowers` registry; while any is named it runs `$SHELL` of the server's process, else the account's shell (`userInfo().shell`), else `/bin/sh`, as a login shell (`-l -i -c`, then `-l -c`), started with only HOME, USER, LOGNAME, SHELL, PATH, TERM, LANG, TMPDIR, ZDOTDIR and XDG_CONFIG_HOME of the server's environment, at most 5 s a run; it runs again when a variable no follower named before is named (saving a key that reads a new `$NAME` runs the startup files once more) and when a startup file it read changes (zsh's `.zshenv`, `.zprofile`, `.zshrc`, `.zlogin` in `$ZDOTDIR` or home and `/etc`, and what they source; bash's and fish's own), never on a clock. A failed read makes the values untrusted until one succeeds; two failed watches stop it until the plugin or the server starts again. So a Pi started by the Mac app and one started from a terminal read the same startup files when `$SHELL` (or the account's shell) and the home folder are the same; the server's own environment matters only through those ten variables, and for `"!command"` keys, which run with the server's whole environment |
| What of Roam's is copied? | `/v1/server/shell-env` exports the runner (`runProgram`) and the followers' registry (`ShellVariableFollowers`), which are used. Not exported, so copied: `config-value.ts` (pi's grammar, unchanged), `key-commands.ts` (only its texts say "web"), and the follower's state machine of `provider-variables.ts` (inlined in `server.ts`); the 15 s budget and the refusals' words follow `model-provider-store.ts` and the providers' messages. `key-source.ts` keys catalogs by a key's digest, which the web keys don't need |
| What if a call runs again? | A tool call rerun after a worker restart (both tools are reads, `replay: "safe"`) asks for its keys again, so a `"!command"` key runs again, as a model provider's command runs once per request, a resumed one included. A key command is meant to read a key (a password manager's CLI), not change one |
| Does the worker hold them? | Only for a call: the call asks `CallKeys` for the keys its tool uses, as a model request gets its auth from `authorize`, and keeps nothing past it. They never reach a page. A provider's error repeating a key (a refused header, a body echoing it) is answered with `[key]` in its place |
| Who may ask `CallKeys`? | Any session's worker of the Pi: unlike `authorize`, it checks no Use on a thing, so plugin code on a worker is trusted with the keys as the server's own plugins are (and as Secrets' callers are). The agents reach them only through the two tools, which the switches and Use gate at each call |
| Why not run the keyed requests on the server instead? | It would keep the keys off the worker altogether, but the core's answers (pages up to 2 MB) would then cross the worker's link at every page of excerpts, and its fetched copies, cancellation and cuts would be split between two processes |
| Does it work with no setup? | Yes: keys exported in the login shell's startup files under Pi's names are used; without any, search goes to Tavily's keyless access, pages to Jina Reader without a key, at their own limits |
| Who may use them? | Every session of the Pi whose agents have the tools: each search counts against the owner's accounts |

## The tools as agents see them

- **Names:** the kind's agent form `tshuw__web__tools`, each tool its verb under it: `tshuw__web__tools__search`,
  `tshuw__web__tools__fetch` (the switches `search` and `fetch`), and the kind's own `__make`, `__config`, `__switch`.
- **Code mode:** the `codemode` section lists the namespace in one line (`WEB_DESCRIPTION`); `api("tshuw__web__tools")`
  gives its instructions (`WEB_INSTRUCTIONS`, Pi's prompt-injection guideline) and the tools' declarations, each
  parameter with Pi's description. A script calls `await tools.tshuw__web__tools__search({ query })` (or
  `tools.tshuw.web.tools.search(...)`) and gets a value: `{ results: [{ title, url, snippet }] }`; a page
  `{ title, chars, content, truncated, fullOutputPath? }`; excerpts `{ title, chars, total, excerpts, nextOffset? }`.
  A failure rejects the script's call with the tool's answer as its message.
- **Not direct:** the tools are behind code mode, as `switchedTools` requires; Pi's are the model's own tools.

## Pi and Roam

| Pi | Roam |
| --- | --- |
| Keys from Pi's environment | Keys from Secrets, set by an owner in Settings |
| `web_search`, `web_fetch`, the model's own tools, with Pi's prompt snippet and guidelines | `tshuw__web__tools__search` and `__fetch` behind code mode; the guidelines are the namespace's line and instructions |
| A failure thrown, as Pi's tools throw | An error result with the same text, which rejects the script's call |
| The cut's notice and "N more results" in the text | The same words as Durable's diagnostics; the cut text and the value for scripts |
| The full text of a cut output in the local temporary directory | In a temporary directory of the conversation's environment, when it has one; none without |
| Fetched copies per Pi session, cleared at `session_shutdown` | Per conversation, for the worker facet's life (its stop or reload forgets them) |
| `pattern` of any length | At most 1,000 characters, so an excerpt (the match and 200 characters each side) stays small in the value for scripts, which Durable does not cut |
| A search result's address as the provider gives it | A result whose address is longer than 4,096 bytes left out before the next provider is asked, and the value keeps the first results within 50KB, for the same reason |
| TUI renderers | None: Roam's transcript shows the tool's output |

## The core: pi-domo's version and the Pi extension

The core is pi-domo's web plugin's logic, its adapter taken off. Against dotfiles' Pi extension it agrees in what the
model sees: the providers, their requests and fallbacks, the errors' words, the URL checks, the excerpts and their
fitting, the cache's ages and size, the order of the fetch's checks (control characters, a cancelled call, `limit`
without `pattern`). The hosts' differences are kept per host: pi-domo returns failures as results and its notices as
diagnostics (Roam does the same), Pi throws and writes notices into the text (the Pi adapter does the same).

- **Kept from Pi:** a call joining a shared fetch checks its signal once more after it is listening. pi-domo doesn't, so
  a provider's request that aborts the call as it starts left the fetch running and cached (Pi's test "a cancelled
  fetch fails and is not cached" fails without it).
- **Kept from pi-domo:** old cache entries trimmed in a loop where Pi drops one; the cache never exceeds its size by
  more than one, so nothing changes.
- **New in both hosts:** a provider's error repeating a key, as it is or escaped in JSON, has `[key]` in its place (in
  a body, before it is cut to 200 characters); a body that is no JSON says "Invalid JSON response" where it gave the
  parser's words, which quote the body. A fetch that would start one asks for its keys first and looks at the copies
  again after: a caller cancelled while asking leaves the others theirs, and one whose keys come late reads the copy
  another call fetched meanwhile. Pi's `truncateHead` is the core's own copy (Pi Roam's API has none); the Pi tests
  pass on it unchanged.

## Where it loads

The folder sits in `~/.config/pi/plugins/`, Pi Roam's folder for its owner's own plugins: every Pi on the machine
loads it (a Pi started with `--dir` reads only its own), an edit taking effect at the next Apply. Pi loads `pi/index.ts`
from `settings.json`. A plugin of the same name installed as a source as well refuses both: remove one.

## Tests

`npm run link:roam` links `node_modules/@earendil-works/pi-roam` to an install outside the repository, as in the
bridges' repositories (`scripts/roam-outside.mjs`). No test reaches the network.

- `test/pi-web.test.cjs`: dotfiles' Pi extension tests, unchanged but for the loader, on the Pi adapter.
- `test/core.test.ts`: pi-domo's tests the Pi tests don't cover: a copy's maximum age, a fetch every caller cancelled,
  malformed entries, the heap of a long pattern search; and a key left out of a provider's error (across the body's
  cut too), a caller cancelled while asking for its keys, a caller whose keys come after the page was fetched.
- `roam/test/server.test.ts`: an owner keeps, replaces (two at once), and removes keys; a worker reads those its tool
  uses; a `$VAR` key (from the login shell, `/bin/sh` in the test's own home folder) and a `!command` key resolved at
  each call; a key not set here from the login shell's `PARALLEL_API_KEY` (unset, then set in `.profile` and read
  again, overridden by a key set here, back after its removal); a missing variable (`$constructor` too), a failing
  command and an output no header takes as problems naming no value, command or output, the other key still given;
  one provider's commands one at a time, and a key removed while its command runs answered from the newest; a key no
  header takes is refused, and so are an Editor, a worker (for `WebKeys`) and an owner
  (for `CallKeys`).
- `roam/test/migration.test.ts`: the keys document of version 1 (commit 6099e8b's tree on the same data directory)
  opened by version 2: its keys stay typed keys, `$` and `!` in them read as they are, their secrets kept by the
  opening's cleanup. Skipped, saying so, in a checkout without that commit.
- `roam/test/turns.test.ts`: one provider's turns (`turns.ts`): a caller that stops waiting leaves the next one
  waiting for the running one; another provider's turn is its own.
- `roam/test/web.test.ts`: the web facet builds for a browser (esbuild, Pi Roam's packages left out): `pi-roam plugin
  check` and the server and worker tests don't build it.
- `roam/test/worker.test.ts`: scripts on a faux model through `testHarness`: search through Tavily and pages through
  Jina Reader with no keys, two pages of excerpts from one copy; the owner's Exa key on both tools; a local address
  refused without a request; a long page cut. The services are a `fetch` stand-in that passes every other request on.

## Found out

| Question | Answer | How |
| --- | --- | --- |
| How are switched tools named? | By their full installed name (`agentTool(Kind.name, verb)`); a bare verb is refused by the harness, reported in the worker's log only | `worker.test.ts`, before and after |
| Can a tool switches kind keep a secret? | Not in its own values: `serveToolSwitches` serves only the switches. The keys are the plugin's own document, the secrets bound to the seeded thing | `tool-switches-server.ts` |
| Does Pi Roam's API cut output at Pi's limits? | No: Durable cuts at its limits with its own notice and no file. The core keeps Pi's `truncateHead`, and the tools declare limits above it, as pi-domo did | Durable `harness/tool.js`, `/v1/worker` exports |
| Does `pi-roam plugin check` build the web facet? | No: it passed while the keys sheet imported the core's `node:net`, which a browser build refuses. The page now imports only `core/providers.ts`, and `web.test.ts` builds it | Sol's review; esbuild |
| Can a keys document change shape? | Its version 1 kept tokens only; version 2 keeps each key's source, version 1's keys migrating as typed keys (the dev Pi had it) | `data.md` |
| Does it run on Pi Roam 1.10.0 (the Mac app's)? | Yes: its `src/`, `plugins/`, Chord and Durable are the same as 1.11.0's; the Roam tests pass on the app's package | `diff -rq`; `test:roam` against the app's package |

## Open

- `WebKeys` changed shape at its version 1 (unreleased: only the dev Pi had the earlier one): a Settings page open
  across the update fails to bind ("does not match the served v1") until it is reloaded.

- A live run: the keys sheet in the Mac app, a search and a fetch with a key and without, a page cut where the
  conversation has a machine (the file there).
- The keys sheet has no page test, and the cleanup of a secret a write left behind (`keepOnly` at the store's opening)
  has none either.
- A conversation's later pages may read a newer copy: a call from offset 0 after five minutes fetches again, and the
  worker keeps 32 copies across its conversations. As in Pi and pi-domo; a copy's id on later pages would fix it.

