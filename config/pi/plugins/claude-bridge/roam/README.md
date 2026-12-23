# Claude Code

Claude models through Claude Code on this Mac, signed in with your own Claude plan. Each request runs Claude Code
with the sign-in it has on the machine Pi runs on; Pi keeps no key.

## For people

- **Sign in:** on the machine Pi runs on, run `claude auth login` with your Claude subscription account. The Claude
  Code model provider is in Pi from the start; its models are in every session's model picker.
- **Subscription only:** a request that would use extra usage, usage credits or an API key ends with an error, and the
  session's later requests are refused until its worker starts again.

## Rules

- **One plan, one person:** every session of the Pi may use the provider, and each request counts against the plan
  Claude Code is signed in with. Keep it to a Pi only you use.
- **Claude Code's own setup stays out:** its tools, skills, `CLAUDE.md` files and memory are off; the agents' tools are
  Pi's, given to Claude Code for each request.
