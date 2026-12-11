import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const render = (_event: unknown, ctx: ExtensionContext) => {
    const name = pi.getSessionName();
    ctx.ui.setTitle(name ? `π - ${name}` : "π");
  };
  pi.on("session_start", render);
  pi.on("agent_start", render);
  pi.on("session_info_changed", render);
}
