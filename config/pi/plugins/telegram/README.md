# telegram

Milo, the user's assistant on Telegram, as a Pi plugin: each chat an allowed user writes in is the
[pi-agents](https://github.com/tshu-w/pi-agents) main Agent `<entry>:<chat_id>`, which replies with the `telegram` tool.

- `core/`: what does not depend on a host, taken from pi-domo's telegram plugin and Milo's `startup.mjs`: the message
  element (`format.ts`, its name a parameter: Pi's `<user-message via="telegram" chat_id message_id>`, pi-domo's
  `<telegram-message …>`), the methods the model may call and what they said to the user (`methods.ts`), Bot API
  requests (`api.ts`), the progress message (`progress.ts`), and `resources/`: `milo.md` and the `telegram` skill, as
  pi-domo has them.
- `pi/`: for Pi.
  - `index.ts`, the extension (`pi.extensions`): the `telegram` tool, active only in a chat's Session, which then goes
    without `message_user` and `questionnaire`; and `/telegram`.
  - `daemon.ts`, the daemon launchd keeps running (`dev.pi-telegram.bot.plist`): it polls Telegram, sends each message
    to its chat's Session through `pd main --name <entry>:<chat> --mode rpc`, shows typing and the progress message
    while that Session works, answers the chat commands, and makes the tool's Bot API calls. The token stays in it:
    Pi and its commands never get it in their environment.
  - `model-fallback.ts`, from Milo: after Pi's retries, a failed run goes on with the next scoped model.

## How it runs

- A message goes to the chat's Session: a turn of its own when the Session is idle, else into the running turn.
- The daemon follows every turn of a chat's Session, also one an Agent's result starts, for typing and progress. It
  lets go of a Session idle for 5 minutes, so that its host can exit; the extension asks it back when a turn starts.
- A restart of the daemon, or newer code, leaves the turns running in their hosts. The next daemon connects again and
  goes on showing them. Only a turn cut off, as when its host goes away, is told of ("上次任务已中断").
  A message the running turn had not taken yet when its host went away is lost with the turn; the chat is told of
  both by that notice.
- A message sent to a Session without pd's confirmation, as when the daemon died meanwhile, is looked for in the
  Session once it is idle and sent again only when it is not there.
- On `session_start` the extension asks the daemon to retire; when the plugin's code on disk differs from its own and
  loads, the daemon exits with 75 once nothing is being sent, and launchd starts the new code.
- Polling: a token Telegram rejects (401) stops it until `/telegram login`; other failures, as another process
  polling the bot (409), are tried again after a wait that doubles up to a minute. `/telegram` says which.
- Typing shows for at most 6 hours of a turn; the progress message stays until the turn ends.
- Chats: allowed users' messages, in their private chats and in groups, as Milo took them; a group's message carries
  `<sender …/>`. A group is served while one of the allowed users who wrote there is still allowed; it is learned from their
  messages, so a group from before takes one more message of theirs.
- Trust: the user's account. The token file and the control socket are private to it, so any process of the user,
  the model's commands too, can read the one and call the other; the token is kept out of environment variables, and
  uploads read any file the user can.
- Extension dialogs are cancelled in hosts no terminal is attached to.

Chat commands: `/ping`, `/status`, `/help` (and `/start`), `/logs` (in a private chat only), `/restart` (the daemon only; turns go on), `/stop`
(the turn, and the chat's messages not taken yet), `/new` (after the running turn, a new main Agent for the entry).

`/telegram` in Pi: `login` (asks for the token), `logout`, `allow <user id>`, `remove <user id>`, `start`, `stop`,
and without an argument the login state and allowed users.

Files: `~/.local/state/pi/telegram/` (`state.json`, `daemon.log`, `control.sock`, `enabled`, `downloads/`) and
`~/.local/share/pi/telegram/` (`token`, `allowed.json`), all private.

## Setup

Requires Node.js 26.15.1+ (it runs the TypeScript itself) and pi-agents' `pd` on PATH. A chat's Session is the main
Agent `telegram:<chat>`: `pd attach <id>` (`/status` gives the ID) or `pd agents` opens it in a terminal.

1. Load the extension in Pi: `plugins/telegram/pi/index.ts` in `settings.json` `extensions`.
2. `mkdir -p ~/.local/state/pi/telegram`, link `dev.pi-telegram.bot.plist` into `~/Library/LaunchAgents/`, and
   `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.pi-telegram.bot.plist`.
3. In Pi: `/telegram start`, `/telegram login`, `/telegram allow <your user id>`.

A host keeps the options of what started it: a chat's Session first opened from a terminal lacks `milo.md`, the skill,
and `model-fallback.ts`. pi-agents counts only `message_user` in "You have sent the user N messages", so a chat's
Session never gets that half of its note.

### Replacing Milo, and back

The plugin takes over Milo's bot and its main Agents `telegram:<chat>` (`PI_TELEGRAM_ENTRY` in the plist), whose
Sessions go on. Two pollers of one token get 409 from Telegram, so only one of the two launchd jobs runs, the other
disabled. A host keeps the options of what started it, so at each change the `telegram:*` hosts are ended first,
once idle, for the new side to open the Sessions again with its own; a disabled bot (`enabled` missing) makes no
Session a chat's, so that Milo's Sessions lose nothing when it comes back. Switch: stop Milo once idle, move its
token, allowed users, and offset (no update comes twice), then `enabled` and `bootstrap`. Back: remove `enabled`,
`bootout` and disable this job, end the `telegram:*` hosts, enable and `bootstrap` Milo's.

## Develop

```sh
npm install --ignore-scripts
npm run check
npm test              # Pi on PATH (1.11)
npm run test:min-pi   # Pi 1.10.0, the lowest supported: PI_MIN_PACKAGE_DIR, or one npm installs in a temporary directory
```

The tests run behind `../../scripts/isolated-test.mjs`. No test reaches Telegram or a model: `test/fake-bot.ts` is the
Bot API and `test/fixtures/model.ts` the model; the end-to-end tests run the daemon on real `pd` hosts in a temporary
home.
