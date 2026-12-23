# Web

Web search and page fetch for agents. Search asks Exa, Parallel and Jina with your keys, then Tavily, which answers
without a key; a page is read by Exa with its key, else by Jina Reader, which reads without one.

## For people

- **No setup needed:** the web tools are in Pi from the start (the Web thing, one of the agent tools). A key you export
  in your shell's startup files as Pi's extension reads it (`EXA_API_KEY`, `PARALLEL_API_KEY`, `JINA_API_KEY`,
  `TAVILY_API_KEY`) is used as it is; without keys, search goes to Tavily and pages to Jina Reader, at their limits for
  unkeyed use.
- **Keys:** an owner opens the Web thing's Settings (This Pi → Things → Web) and sets a key for Exa, Parallel, Jina or
  Tavily: the key itself, or where to get it, as a model provider's key value takes it: `"$NAME"` or `"${NAME}"` reads a
  variable of the login shell on the server's machine, `"!command"` runs a command there and takes its output. What
  was typed is kept in the Pi's vault (Secrets) and never shown again. A key set here wins over the environment's;
  Remove forgets it, and the environment's counts again.
- **Where each key comes from**, as its row says (never a value or a command): "Set here", "Set here: from $NAME",
  "Set here: from a command", "From the environment (EXA_API_KEY)" (none set here, the login shell's variable is set),
  or "Not set".
- **Switches:** Settings switches each tool off, for Pi or for a place (Override here), as for every agent tools thing.

## For agents

`tshuw__web__tools`, behind code mode:

- `tshuw__web__tools__search({ query, numResults? })`: answers `{ results: [{ title, url, snippet }] }`, at most
  `numResults` (5 unless given, at most 10).
- `tshuw__web__tools__fetch({ url, pattern?, limit?, offset? })`: a page's readable text, `{ title, chars, content,
  truncated, fullOutputPath? }`, cut at 2,000 lines and 50KB (the whole text in a file where the conversation has a
  machine); with `pattern` (at most 1,000 characters), the excerpts around each case-insensitive match instead,
  `{ title, chars, total, excerpts, nextOffset? }`, `limit` at a time (10 unless given) from `offset`, read from the
  conversation's fetched copy.

```ts
const { results } = await tools.tshuw__web__tools__search({ query: "pi roam release notes" });
const page = await tools.tshuw__web__tools__fetch({ url: results[0].url, pattern: "breaking" });
return page.excerpts;
```

## Rules

- **Local and private addresses are refused:** `localhost`, `.local`, `.internal`, `.lan`, `home.arpa`, names without
  a dot, and IP addresses of this machine or its network; the services could not reach them. A public name that
  resolves to a private address is left to the services.
- **Keys stay on the server:** a call that needs a service asks for the keys its tool uses (a fetch: Exa's and Jina's)
  and keeps none; pages and the browser never get them, and a provider's error repeating one shows `[key]`. Every
  session of this Pi may use them, so each search counts against the owner's accounts.
- **The environment is the login shell's,** on the server's machine, as a terminal you open there has it (the shell
  environment plugin's reading, the one model providers' `"$NAME"` keys use), read again when a startup file changes;
  never the environment the server was started with. A key not set here is its variable there at each call; unset, or
  while the shell can't be read, there is none and the keyless providers answer.
- **References resolve at each call, on the server, and are never kept resolved:** a variable as the login shell has
  it now; a command with the server's environment in the server user's home folder, at most 10 s, once per call that
  needs its key (a password manager's CLI costs its run time on each), one provider's at a time; every wait of one
  call's keys within 15 s. A key changed while it was read is read again from the newest. A variable not set, a
  command that fails, prints nothing or prints what no request header takes, or a key too slow leaves that provider
  out of the call, said in the call's answer when no other provider answers ("- Exa: key command failed"), never a
  value, a command or what it printed; the other providers still answer. A key typed as it is is printable ASCII without spaces; text
  starting with `!` or reading a `$NAME` is a reference; anywhere `$$` and `$!` stand for a `$` and a `!`, so a key
  that starts with `!` or holds `$NAME` is typed `$!…` or `…$$NAME…` (pi's grammar, as a model provider's key value).
- **Fetched copies:** a conversation's later pages of excerpts read its copy of the page for at most an hour; a call
  from offset 0 fetches again after five minutes, and later pages then read the new copy. The worker keeps 32 copies
  across its conversations, and its stop or reload forgets them; a later page whose copy is gone asks to fetch again
  from offset 0.
- **Both tools are reads:** a restart runs them again, a key command included: a key command reads a key, never
  changes one.
