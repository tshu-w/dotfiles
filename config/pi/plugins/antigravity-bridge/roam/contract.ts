// The Antigravity model provider kind: one in Pi, its models the Gemini models Antigravity serves, each request run by
// Antigravity's command line (`agy acp`) on this machine with its own sign-in.

import { type IdOf, obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { antigravityPlugin } from "./plugin.ts";

/**
 * The Antigravity model provider: seeded in Pi, fixed there. Nothing to sign in to (`agy` keeps its own sign-in), so
 * `authorize` gives a placeholder key and `signInAgain` is refused; no live catalog.
 */
export const AntigravityProvider = antigravityPlugin.thing("provider", {
	implements: ModelProvider,
	version: 1,
	ticks: {},
	input: obj({}),
	seed: { name: "Antigravity", input: {} },
});

/** The Antigravity model provider's id. */
export type AntigravityProviderId = IdOf<typeof AntigravityProvider>;

/** The pi-ai provider id and API of its models (the core's `PROVIDER_ID`). */
export const ANTIGRAVITY = "antigravity" as ProviderTypeId;
