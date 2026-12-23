# Secret Guard

Keeps the agents out of credential files and takes secrets out of what tools give back to them, in every session of
this Pi.

## For people

- **Blocked:** a tool call naming a credential file (`~/.netrc`, `~/.authinfo`, `~/.ssh/id_*`, `~/.aws/credentials`,
  `~/.gnupg/`, `~/.password-store/`, GitHub CLI, Docker and Git credentials, `~/.vault-token`): read, write and edit by
  their path; bash, PowerShell and terminals by the command typed. The agent is told the call was blocked and why.
- **Redacted:** private keys, bearer tokens, passwords in URLs and known API token shapes in every tool's result
  (scripts, MCP tools and terminals included); `*_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD` assignments in command
  output; secret fields of config files the agent reads (`.env`, JSON, YAML, TOML and the like). The agent sees
  `[REDACTED]` and a note not to write it back into files.
- **Off:** turn the plugin off on the Plugins page; nothing else changes.

## Rules

- **A guard, not a wall:** it catches the usual ways an agent reads a secret by accident. A command that builds a path
  at run time, or a program that prints a secret in a shape it doesn't know, gets past it.
- **What the agent gets:** a result is redacted before it is kept, so the agent and its scripts get the redacted one.
  What only people see is not: a command's output while it runs, a tool's card (an edit's diff), a long output's full
  copy on disk.
