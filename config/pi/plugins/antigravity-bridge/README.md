# antigravity-bridge

Gemini models through Antigravity (`agy acp`), signed in with your own Google account: one core, two hosts.

- `core/`: the bridge (no host's API): Pi's requests run by `agy acp` with Pi's tools over MCP, its history imported
  into Antigravity's native sessions and resumed from saved checkpoints. A session's `agy` stops after ten minutes
  idle (no request starting, running, or waiting for a tool result); its next turn resumes from the checkpoint.
  `agy` gives up on a tool call after 3 minutes (a fixed limit; MCP progress does not extend it): the bridge ends the
  turn then. For a call Pi runs, the error comes with Pi's late result (or, after a compaction in between, the turn
  continues from that result in a new native session); a call never given to Pi ends the turn with a pending-tool
  error. No call is run again. A queued call agy gave up on is not given to Pi. `agent`/`program` `wait` is capped
  at 150 s, also when it gives no `timeout`. Known gaps: a call agy gave up on early is reported as the 3-minute limit
  if its prompt then ends 175 s or more after the call while Pi still runs it; and agy giving up while the bridge still
  drains stream hooks after the prompt completed, or a steered prompt whose completion time is taken late, may end or
  classify that turn wrongly.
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

## Windows setup

Windows does not expose file owners through Node's `stat.uid`. Before using either host, build the owner
check with Go 1.27 from this directory in PowerShell, under the account that runs Pi:

```powershell
New-Item -ItemType Directory -Force "$HOME\.local\bin" | Out-Null
Push-Location win-owner
go build -trimpath -o "$HOME\.local\bin\agy-check-owner.exe" .
Pop-Location
node --test test/antigravity-usage.test.cjs
```

Keep the executable in that user-controlled location. The bridge runs it once per file check, including
while sampling context. Missing or failed checks block verification. The profile and conversations directories
must belong to the current user. SQLite files must also belong to that user, except that an elevated process
can use files owned by the local Administrators group. Reparse points are rejected. This checks ownership,
not all access permissions: keep the profile private and use a non-elevated account when possible.
