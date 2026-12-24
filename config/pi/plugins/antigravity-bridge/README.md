# antigravity-bridge

Gemini models through Antigravity (`agy acp`), signed in with your own Google account: one core, two hosts.

- `core/`: the bridge (no host's API): Pi's requests run by `agy acp` with Pi's tools over MCP, its history imported
  into Antigravity's native sessions and resumed from saved checkpoints. A session's `agy` stops after ten minutes
  idle (no request starting, running, or waiting for a tool result); its next turn resumes from the checkpoint.
- `pi/`: the Pi extension (`pi.extensions`).
- `roam/`: the Pi Roam plugin `tshuw.antigravity` (`chord.plugins`), its docs in `roam/README.md`.

## Develop

```sh
npm install --ignore-scripts
npm run link:roam   # Pi Roam outside the repository, for test:roam (docs/roam.md, "Tests")
npm run check
npm test            # test:pi (Homebrew's Pi) and test:roam
```

Notes on the Roam plugin, its tests and what was found out: [docs/roam.md](docs/roam.md).
