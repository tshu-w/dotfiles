// The web plugin on the page: its tools kind's page (`switchesPage`: its switches in Settings, then the owner's keys)
// and its texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, PublicIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { WEB_SWITCHES, WebToolsKind } from "./contract.ts";
import { KeysPart } from "./keys.tsx";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	switchesPage(self, WebToolsKind, {
		makeRow: CheckRow,
		title: messages.message("kindTitle"),
		icon: PublicIcon,
		switches: WEB_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			search: { label: messages.message("toolSearch") },
			fetch: { label: messages.message("toolFetch") },
		},
		more: KeysPart,
	});
});
