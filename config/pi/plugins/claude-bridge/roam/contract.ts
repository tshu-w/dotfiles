// The Claude Code model provider kind: one in Pi, its models Anthropic's as Claude Code serves them, each request run by
// Claude Code on this machine with its own sign-in.

import { type IdOf, obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { claudePlugin } from "./plugin.ts";

/**
 * The Claude Code model provider: seeded in Pi, fixed there. Nothing to sign in to (Claude Code keeps its own sign-in),
 * so `authorize` gives a placeholder key and `signInAgain` is refused; no live catalog.
 */
export const ClaudeCodeProvider = claudePlugin.thing("provider", {
	implements: ModelProvider,
	version: 1,
	ticks: {},
	input: obj({}),
	seed: { name: "Claude Code", input: {} },
});

/** The Claude Code model provider's id. */
export type ClaudeCodeProviderId = IdOf<typeof ClaudeCodeProvider>;

/** The pi-ai provider id and API of its models (the Pi extension's `PROVIDER_ID`). */
export const CLAUDE_CODE = "claude-code" as ProviderTypeId;
