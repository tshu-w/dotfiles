# secret-guard

Keeps agents out of credential files and redacts secrets from tool output: one core, two hosts.

- `core/`: the guard (no host's API): the credential paths a call may name, and the redaction rules for a tool's
  output (`redact.ts`, `guard.ts`).
- `pi/`: the Pi extension (`pi.extensions`), its hooks `tool_call` and `tool_result`.
- `roam/`: the Pi Roam plugin `tshuw.guard` (`chord.plugins`), its docs in `roam/README.md`.

## Develop

```sh
npm install --ignore-scripts
npm run link:roam   # Pi Roam outside the repository, for test:roam (docs/roam.md, "Tests")
npm run check
npm test            # test:pi (Homebrew's Pi) and test:roam
```

Notes on the Roam plugin, its tests and what was found out: [docs/roam.md](docs/roam.md).
