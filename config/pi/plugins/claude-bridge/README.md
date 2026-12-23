# claude-bridge

Claude models through Claude Code, signed in with your own Claude plan: one core, two hosts.

- `core/`: the bridge (no host's API): Pi's requests run by Claude Code through the Agent SDK, its sessions resumed or
  forked from saved points.
- `pi/`: the Pi extension (`pi.extensions`).
- `roam/`: the Pi Roam plugin `tshuw.claude` (`chord.plugins`), its docs in `roam/README.md`.

## Develop

```sh
npm install --ignore-scripts
npm run link:roam   # Pi Roam outside the repository, for test:roam (docs/roam.md, "Tests")
npm run check
npm test            # test:pi (Homebrew's Pi) and test:roam
```

Notes on the Roam plugin, its tests and what was tried in a Roam of its own: [docs/roam.md](docs/roam.md).
