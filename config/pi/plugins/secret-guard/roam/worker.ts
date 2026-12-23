// Secret Guard on a session's worker: its tool hooks in every conversation, as an always-installed extension.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { secretGuard } from "./guard.ts";

export default defineFacet((_host, self) => {
	self.contribute(HarnessPlugins, [secretGuard]);
});
