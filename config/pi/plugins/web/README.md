# web

Web search and page fetch for agents: one core, two hosts.

- `core/`: search (Exa → Parallel → Jina with whichever keys there are, then Tavily, keyless without its key), fetch
  (Exa contents → Jina Reader, keyless without its key) with the refusal of local and private addresses, the fetched
  copies later pages of excerpts read, and output cut at Pi's limits. No host's API: a host gives it the keys at each
  call. Taken from pi-domo's web plugin.
- `pi/`: the Pi extension (`pi.extensions`): `web_search` and `web_fetch`, keys from `EXA_API_KEY`,
  `PARALLEL_API_KEY`, `JINA_API_KEY` and `TAVILY_API_KEY`, as dotfiles' `pi-web` has them.
- `roam/`: the Pi Roam plugin `tshuw.web` (`chord.plugins`), its docs in `roam/README.md`.

## Develop

```sh
npm install --ignore-scripts
npm run link:roam   # Pi Roam outside the repository, for test:roam (docs/roam.md, "Tests")
npm run check
npm test            # test:pi (Homebrew's Pi) and test:roam
```

No test reaches the network: every request to a service is answered by the test. Notes on the Roam plugin, its tests
and what was found out: [docs/roam.md](docs/roam.md).
