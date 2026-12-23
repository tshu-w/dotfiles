import {
  AssistantMessageComponent, BranchSummaryMessageComponent, CompactionSummaryMessageComponent,
  CustomMessageComponent, ToolExecutionComponent, UserMessageComponent, keyText, type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";

interface DisplayMode {
  chatContainer: Container; toolOutputExpanded: boolean; outputPad: number;
  session: { isStreaming: boolean; getActiveToolNames?(): string[]; sessionManager?: { getLeafId(): string | null; getBranch(): { type: string; message?: unknown }[] } };
  ui: { requestRender(force?: boolean): void }; setToolsExpanded(expanded: boolean): void; showStatus(message: string): void;
}
type DisplayPrototype = { toggleToolOutputExpansion(this: DisplayMode): void; renderInitialMessages(this: DisplayMode): void; rebuildChatFromMessages(this: DisplayMode): void };
type AssistantView = {
  lastMessage?: AssistantMessage; isStreaming: boolean; outputPad: number; timestamp?: string | number;
  markdownTheme: ConstructorParameters<typeof AssistantMessageComponent>[2];
  markdownTransformers: ConstructorParameters<typeof AssistantMessageComponent>[5];
};

const FAILED = new Set(["error", "aborted", "length"]);
const VIEWS = Symbol.for("pi-custom.transcript-display.views");
const CONTROL = Symbol.for("pi-custom.transcript-display.control");
type View = { render(width: number): readonly string[]; handleMouse(event: unknown): unknown; invalidate(): void };
type Hook = "render" | "handleMouse" | "invalidate";
type Control = { view?: View; release(): void };

// Wraps the chat's renderer once and switches views through `view`, so a wrapper another extension installs later
// stays in the chain across toggles. Each hook is unwound on shutdown only while still outermost, and one that another
// extension unwound since, by restoring what it wrapped or the prototype's, is wrapped anew.
function control(chat: Container): Control {
  const host = chat as Container & { [CONTROL]?: Control & { attach(): void } };
  const ctl = host[CONTROL] ??= (() => {
    const hooks = new Map<Hook, { inner: any; wrapper?: (...args: any[]) => any }>();
    const self: Control & { attach(): void } = {
      attach() {
        const proto = Object.getPrototypeOf(chat);
        for (const key of ["render", "handleMouse", "invalidate"] as const) {
          const hook = hooks.get(key), current = chat[key];
          if (hook?.wrapper && Object.hasOwn(chat, key) && current !== hook.inner && current !== proto?.[key]) continue;
          const inner = current as any;
          const wrapper = key === "render" ? function (this: Container, width: number) { return self.view ? self.view.render(width) : inner.call(this, width); }
            : key === "handleMouse" ? function (this: Container, event: unknown) { return self.view ? self.view.handleMouse(event) : inner?.call(this, event); }
            : function (this: Container) { inner.call(this); self.view?.invalidate(); };
          hooks.set(key, { inner, wrapper });
          (chat as any)[key] = wrapper;
        }
      },
      release() {
        self.view = undefined;
        for (const [key, hook] of hooks) if (chat[key] === hook.wrapper) { (chat as any)[key] = hook.inner; hook.wrapper = undefined; }
      },
    };
    return self;
  })();
  ctl.attach();
  return ctl;
}

function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`;
}
const isUserInput = (c: Component) => c instanceof UserMessageComponent || (c instanceof CustomMessageComponent && (c as any).message.details?.user === true);
const spokenToUser = (c: Component) => c instanceof ToolExecutionComponent && (c as any).toolName === "message_user" && typeof (c as any).result?.details?.toUser?.text === "string" && !(c as any).result?.isError;
const spokeInEntry = (e: { type: string; message?: any }) => e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "message_user" && typeof e.message.details?.toUser?.text === "string" && !e.message.isError;

function compactTranscript(mode: DisplayMode, getTheme: () => Theme): () => void {
  mode.setToolsExpanded(false);
  const chat = mode.chatContainer, projection = new Container();
  const assistants = new WeakMap<Component, { texts: string[]; stopReason: AssistantMessage["stopReason"]; errorMessage: AssistantMessage["errorMessage"]; isStreaming: boolean; outputPad: number; component: AssistantMessageComponent }>();
  const streamed = new WeakSet<Component>(), finished = new WeakMap<Component, number>();
  let ruleCache = new Map<string, Text>(), ruleCacheWidth = -1, ruleCachePad = -1, ruleCacheTheme: Theme | undefined;
  let spokeInBranch = false, read = 0, lastRead: unknown, leaf: string | null | undefined;

  const view: View = { render(width) {
    projection.clear();
    const children = chat.children, len = children.length, streaming = mode.session.isStreaming, sessions = mode.session.sessionManager;
    if (sessions && sessions.getLeafId() !== leaf) {
      leaf = sessions.getLeafId();
      const branch = sessions.getBranch();
      if (branch[read - 1] !== lastRead) { read = 0; spokeInBranch = false; }
      for (let i = read; i < branch.length && !spokeInBranch; i++) if (spokeInEntry(branch[i]!)) spokeInBranch = true;
      read = branch.length; lastRead = branch.at(-1);
    }
    const isRecovered = new Uint8Array(len);
    let hasLater = 0, spoken = spokeInBranch || !!mode.session.getActiveToolNames?.().includes("message_user");
    for (let i = len - 1; i >= 0; i--) {
      isRecovered[i] = hasLater;
      const c = children[i]!;
      if (!spoken && spokenToUser(c)) spoken = true;
      if (isUserInput(c)) hasLater = 0;
      else if (c instanceof ToolExecutionComponent || (c instanceof AssistantMessageComponent && (c as unknown as AssistantView).lastMessage)) hasLater = 1;
    }
    const folded = new Set<Component>(), starts = new Map<number, { start?: number; end?: number }>(), first: { start?: number; end?: number } = {};
    let last = first, turn: Component[] = [], ended = true;
    const finish = () => { for (let i = 0; i < (spoken ? turn.length : Math.max(0, turn.length - 1)); i++) folded.add(turn[i]!); turn = []; };
    for (let i = 0; i < len; i++) {
      const c = children[i]!;
      if (isUserInput(c) || (ended && last.end !== undefined && c instanceof CustomMessageComponent)) {
        finish();
        const stamp = c instanceof CustomMessageComponent ? (c as any).message.timestamp : (c as any).timestamp;
        last = { start: stamp === undefined ? undefined : new Date(stamp).getTime() };
        starts.set(i, last); ended = false; continue;
      }
      if (c instanceof AssistantMessageComponent) {
        const view = c as unknown as AssistantView, m = view.lastMessage;
        if (!m) continue;
        ended = m.stopReason !== "toolUse"; last.start ??= m.timestamp;
        if (view.isStreaming) streamed.add(c); else if (streamed.has(c) && !finished.has(c)) finished.set(c, Date.now());
        last.end = finished.get(c) ?? (view.timestamp === undefined ? m.timestamp : new Date(view.timestamp).getTime());
        if (m.content.some((p) => p.type === "text" && p.text.trim()) && (!FAILED.has(m.stopReason) || isRecovered[i])) turn.push(c);
      }
    }
    // Once replies go through message_user, plain texts fold while they stream too.
    if (!streaming || spoken) finish();

    const running = streaming ? last : undefined, theme = getTheme(), key = keyText("app.tools.expand"), nextRules = new Map<string, Text>();
    if (width !== ruleCacheWidth || mode.outputPad !== ruleCachePad || theme !== ruleCacheTheme) {
      ruleCache.clear(); ruleCacheWidth = width; ruleCachePad = mode.outputPad; ruleCacheTheme = theme;
    }
    let current = starts.get(0) ?? first, timed = false, steps = 0, retries = 0, failures = 0, notes = false, messages = false;
    let tools: string[] = [], kept: Component[] = [];
    const rule = (head: string, retry = "", names: string[] = []) => {
      const gap = projection.children.at(-1) instanceof Spacer ? "" : "\n";
      const cacheKey = JSON.stringify([gap, head, retry, names, key ?? ""]);
      let node = nextRules.get(cacheKey) ?? ruleCache.get(cacheKey);
      if (!node) {
        const hint = key ? theme.fg("muted", head || retry ? ", " : "") + theme.fg("dim", key) + theme.fg("muted", " to expand") : "";
        const label = (shown: string[]) => theme.fg("muted", head) + retry + theme.fg("muted", shown.length ? `: ${shown.join(", ")}` : "") + hint;
        const inner = Math.max(0, width - 2 * mode.outputPad), room = Math.max(0, inner - 8);
        let text = label(names);
        for (let count = names.length - 1; count >= 0 && visibleWidth(text) > room; count--) text = label([...names.slice(0, count), "…"]);
        const line = theme.fg("borderMuted", "─── ") + truncateToWidth(text, room) + theme.fg("borderMuted", " ───");
        node = new Text(`${gap}${truncateToWidth(line, inner)}`, mode.outputPad, 0);
      }
      nextRules.set(cacheKey, node);
      projection.addChild(node);
    };
    const show = () => { for (const c of kept) projection.addChild(c); kept = []; };
    const fold = (force = false) => {
      if ((!steps && !retries && !notes) || (!force && current.end === undefined)) return show();
      let head = steps ? `${steps} step${steps > 1 ? "s" : ""}` : "";
      if (!timed && current !== running && current.start !== undefined && current.end !== undefined) head = [`Worked for ${elapsed(current.end - current.start)}`, head].filter(Boolean).join(", ");
      timed = true;
      const retry = retries ? theme.fg("muted", head ? ", " : "") + theme.fg("warning", `${retries} ${retries > 1 ? "retries" : "retry"}`) : "";
      // Steps whose tool returned an error, as retries are shown; one form for any number.
      const failed = failures ? theme.fg("muted", head || retries ? ", " : "") + theme.fg("warning", `${failures} failed`) : "";
      rule(head, retry + failed, [...new Set(tools), ...(messages ? ["messages"] : [])]);
      steps = retries = failures = 0; notes = messages = false; tools = []; show();
    };
    for (let i = 0; i < len; i++) {
      const child = children[i]!, next = starts.get(i);
      if (next) { fold(); current = next; timed = false; }
      if (spokenToUser(child)) { if (current === running) { fold(); projection.addChild(child); } else kept.push(child); }
      else if (child instanceof ToolExecutionComponent) { steps++; tools.push((child as any).toolName); if ((child as any).result?.isError && !(child as any).isPartial) failures++; }
      else if (child instanceof BranchSummaryMessageComponent || child instanceof CompactionSummaryMessageComponent) { fold(true); rule(child instanceof BranchSummaryMessageComponent ? "Branch summary" : "Compaction summary"); }
      else if (child instanceof CustomMessageComponent && !isUserInput(child)) { steps++; messages = true; }
      else if (child instanceof AssistantMessageComponent) {
        const src = child as unknown as AssistantView, msg = src.lastMessage;
        if (!msg) continue;
        const content = msg.content.filter((p): p is TextContent => p.type === "text" && !!p.text.trim());
        const failed = FAILED.has(msg.stopReason), retried = failed && !!isRecovered[i];
        if (!content.length && (!failed || retried)) { if (retried) retries++; continue; }
        if (folded.has(child)) { notes = true; if (retried) retries++; continue; }
        fold();
        const stopReason = retried ? "stop" : msg.stopReason, errorMessage = retried ? undefined : msg.errorMessage, { isStreaming, outputPad } = src;
        let cached = assistants.get(child);
        if (!cached || cached.stopReason !== stopReason || cached.errorMessage !== errorMessage || cached.isStreaming !== isStreaming
          || cached.outputPad !== outputPad || cached.texts.length !== content.length || content.some((p, j) => p.text !== cached!.texts[j])) {
          const component = cached?.outputPad === outputPad ? cached.component
            : new AssistantMessageComponent(undefined, true, src.markdownTheme, "", outputPad, src.markdownTransformers);
          component.updateContent({ ...msg, content, stopReason, errorMessage }, isStreaming);
          assistants.set(child, cached = { texts: content.map((p) => p.text), stopReason, errorMessage, isStreaming, outputPad, component });
        }
        projection.addChild(cached.component);
        if (retried) retries++;
      } else { if (!next) fold(); projection.addChild(child); }
    }
    fold(true);
    ruleCache = nextRules;
    return projection.render(width);
  }, handleMouse: (e) => projection.handleMouse(e as Parameters<Container["handleMouse"]>[0]),
  invalidate() { projection.invalidate(); ruleCache.clear(); } };
  const ctl = control(chat);
  ctl.view = view;
  return () => { if (ctl.view === view) ctl.view = undefined; };
}

export function installTranscriptDisplay(prototype: DisplayPrototype, getTheme: () => Theme): () => void {
  // Each mode seen, with how to leave the compact view while it is on; handed to the next install on reload.
  const original = prototype.toggleToolOutputExpansion, modes = new Map<DisplayMode, (() => void) | undefined>();
  const views = (prototype as { [VIEWS]?: Map<DisplayMode, boolean> })[VIEWS] ??= new Map();
  for (const [mode, compacted] of views) modes.set(mode, compacted ? compactTranscript(mode, getTheme) : undefined);
  views.clear();
  const restoreRenderers = (["renderInitialMessages", "rebuildChatFromMessages"] as const).map((name) => {
    const fn = prototype[name];
    function wrapped(this: DisplayMode) { if (!modes.has(this)) modes.set(this, compactTranscript(this, getTheme)); return fn.call(this); }
    prototype[name] = wrapped;
    return () => { if (prototype[name] === wrapped) prototype[name] = fn; };
  });
  function toggle(this: DisplayMode) {
    const showStatus = this.showStatus; this.showStatus = () => {};
    try {
      const restore = modes.get(this);
      if (restore) { restore(); modes.set(this, undefined); this.setToolsExpanded(false); }
      else if (this.toolOutputExpanded) modes.set(this, compactTranscript(this, getTheme));
      else original.call(this);
    } finally { this.showStatus = showStatus; }
    this.ui.requestRender(true);
  }
  prototype.toggleToolOutputExpansion = toggle;
  return () => {
    for (const [mode, restore] of modes) {
      views.set(mode, !!restore);
      restore?.();
      (mode.chatContainer as Container & { [CONTROL]?: Control })[CONTROL]?.release();
    }
    modes.clear();
    for (const r of restoreRenderers) r();
    if (prototype.toggleToolOutputExpansion === toggle) prototype.toggleToolOutputExpansion = original;
  };
}
