// The web tools kind (`tshuw.web.tools`, one of the agent tools): whether the session's agents get the web tools
// (`tshuw__web__tools__search`, `tshuw__web__tools__fetch`), one switch each. The plugin seeds one in Pi, so every
// session has them unless a place hides it or a nearer one overrides it. Data only: every facet imports it.

import type { IdOf } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { webPlugin } from "./plugin.ts";

// The plugin's message catalog, for translations (`translations`).
export { messages } from "./messages.ts";

/** The web tools' switches, in the order Settings shows them. */
export const WEB_SWITCHES = ["search", "fetch"] as const;

/** The web tools: one switch per tool; Use gives the agents those switched on. */
export const WebToolsKind = webPlugin.thing("tools", toolSwitches(WEB_SWITCHES, "Web"));

/** A web tools thing's id. */
export type WebToolsId = IdOf<typeof WebToolsKind>;
