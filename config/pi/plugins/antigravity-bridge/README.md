# antigravity-bridge

Gemini models through Antigravity (`agy acp`), signed in with your own Google account: one core, two hosts.

- `core/`: the bridge (no host's API): Pi's requests run by `agy acp` with Pi's tools over MCP, its history imported
  into Antigravity's native sessions and resumed from saved checkpoints. A session's `agy` stops after ten minutes
  idle (no request starting, running, or waiting for a tool result); its next turn resumes from the checkpoint.
  An imported tool result over 48 KiB keeps its head and tail around agy's own marker, `<truncated N of M bytes from
  the middle of the output>` (N bytes of M left out). When Pi's tools, `read` among them, run on this
  machine (Pi, unless pi-exec's latest environment is another machine's or unavailable; Roam, when all of a session's
  conversations work on This device), its full text is saved where agy saves a long result of its own,
  `brain/<native session>/.system_generated/steps/<step>/output.txt` in Antigravity's folder, and the result ends
  with agy's own pointer to that file. Each import saves its own copy, and none is removed (agy keeps `brain/` too);
  on Pi a request run once saves none. Once the tools stop running here, a new turn imports the history again, if it
  can be imported, rather than resuming a native session that points to such files; that change alone does not end a
  pending tool call. Known gaps: `read` pages by lines, and agy saves a `read` result over 10 KiB to a file of its
  own, so a line over 10 KiB in such a file is not paged; tools moving off this machine during an import's few seconds
  are seen only at the next turn; the folders are checked before the file is written, which another writer to
  Antigravity's folder could race.
  `agy` gives up on a tool call after 3 minutes (a fixed limit; MCP progress does not extend it): the bridge ends the
  native turn then. For a call Pi runs on a session's own bridge, Pi's late result continues the turn, if the history
  can be imported, in a new native session, its history imported (a tool result over 48 KiB shortened, its images left
  out), as after a compaction: each such call imports the history again (the call itself is not run again), as can a
  retry. A one-off request's bridge is gone by then, and so is any bridge after a restart of Pi or of the Roam worker
  while the tool ran. A call no longer pending when agy gives up on it (its result already sent to agy, Pi running a
  later call) ends the turn with the limit's error instead. A call never given to Pi ends the turn with a pending-tool
  error. No call is run again. A queued call agy gave up on is not given to Pi. `agent`/`program` `wait` is capped at
  150 s, also when it gives no `timeout`. Known gaps: a call agy gave up on early is taken for the 3-minute limit if
  its prompt then ends 175 s or more after the call while Pi still runs it; and agy giving up while the bridge still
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
