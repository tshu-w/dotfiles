// The Antigravity model provider on a session's worker: its kind and the requests' code. `agy` runs in the session's
// folder when the session works on This device (the agents holding Work there), else in the worker's own directory;
// the bridges' state is kept in the worker's directory, and the worker's stop ends their running requests.

import { join } from "node:path";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HeldThings, SessionSettings, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { AntigravityProvider } from "./contract.ts";
import { antigravityPlugin } from "./plugin.ts";
import { antigravityRequests } from "./provider.ts";

export default defineFacet((host, self) => {
	thingHarness(self, AntigravityProvider);
	// The requests read registries (the worker's directory, the session's location): a facet's setup only contributes,
	// so they come from a host-lifetime object of its own.
	contribute(host, antigravityPlugin.id("requests"), (part) => {
		const runtime = part.registry(WorkerRuntime).value;
		const settings = part.registry(SessionSettings);
		const held = part.registry(HeldThings);
		const thisDevice = (machine: string) =>
			[...(held.value?.things.values() ?? [])].some((things) =>
				things.some((one) => one.thing === machine && one.kind === ThisDevice.name && one.granted.has("work")),
			);
		const cwd = () => {
			const known = settings.value?.known === true ? settings.value : undefined;
			// The main conversation's: its own when it has one (also none), else the session's (`locationsOf`).
			const own = known?.conversations.get(known.main)?.location;
			const location = own === undefined ? (known?.location ?? null) : own;
			return location !== null && thisDevice(location.machine) ? location.folder : runtime.dir;
		};
		const requests = part.open(
			async () => antigravityRequests({ dir: join(runtime.dir, "antigravity"), cwd }),
			(opened) => opened.close(),
		);
		part.contribute(ModelProviderCode, [
			{ kind: AntigravityProvider.name, load: async () => requests.value.provider },
		]);
	});
});
