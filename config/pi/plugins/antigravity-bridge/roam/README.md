# Antigravity

Gemini models through Antigravity on this Mac, signed in with your own Google account. Each request runs
Antigravity's command line (`agy acp`) with the sign-in it has on the machine Pi runs on; Pi keeps no key.

## For people

- **Sign in:** on the machine Pi runs on, run `agy` and sign in with your Google account. The Antigravity model
  provider is in Pi from the start; its models (Gemini 4 Hydrogen, Neon and Carbon) are in every session's model
  picker.
- **Conversations carried over:** a conversation continues its Antigravity session, also after Pi Roam's worker
  stopped. One started with another model, or whose history changed since (a compaction), is copied into a new
  Antigravity session first; very long tool results are shortened (their full text saved for `read` when all the
  session's conversations work on This device) and their images left out, and so are images in
  messages that Antigravity would not take (an unsupported or incomplete file, over 20 MB, over 30 MB in one message,
  or over 32,768 pixels a side).

## Rules

- **One account, one person:** every session of the Pi may use the provider, and each request counts against the
  Google account `agy` is signed in with. Keep it to a Pi only you use.
- **Antigravity's own setup stays out:** its tools, customizations and file access are off; the agents' tools are
  Pi's, given to `agy` for each request. Its sessions are kept in `~/.gemini`, as `agy`'s own are.
