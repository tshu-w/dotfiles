import {
  AssistantMessageComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  keyText,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";

// Scoped private-API patch: retain Pi's live components and project only their display.
interface DisplayMode {
  chatContainer: Container;
  toolOutputExpanded: boolean;
  outputPad: number;
  session: { isStreaming: boolean; sessionManager?: { getLeafId(): string | null; getBranch(): { type: string; message?: unknown }[] } };
  ui: { requestRender(force?: boolean): void };
  setToolsExpanded(expanded: boolean): void;
  showStatus(message: string): void;
}

type DisplayPrototype = {
  toggleToolOutputExpansion(this: DisplayMode): void;
  renderInitialMessages(this: DisplayMode): void;
  rebuildChatFromMessages(this: DisplayMode): void;
};

type AssistantView = {
  lastMessage?: AssistantMessage;
  isStreaming: boolean;
  markdownTheme: ConstructorParameters<typeof AssistantMessageComponent>[2];
  outputPad: number;
  markdownTransformers: ConstructorParameters<typeof AssistantMessageComponent>[5];
};

type CustomView = { message: { timestamp?: number; details?: { user?: boolean } } };

const FAILED = ["error", "aborted", "length"];

// A turn's start and the end of its last assistant message, in milliseconds; only replies set `end`.
type Turn = { start?: number; end?: number };

// As Codex shows elapsed time: 45s, 1m 05s, 1h 02m.
function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

function isUserInput(child: Component): boolean {
  if (child instanceof UserMessageComponent) return true;
  // pi-agents marks the user's own input, which shows as a user message.
  return child instanceof CustomMessageComponent
    && (child as unknown as CustomView).message.details?.user === true;
}

// What pi-agents' main Agent said to the user through its `message_user` tool, which it shows as a reply: the one place
// that knows the shape, `details.toUser = { text }` on the tool's result.
function spokenToUser(child: Component): boolean {
  if (!(child instanceof ToolExecutionComponent)) return false;
  const { toolName, result } = child as unknown as { toolName: string; result?: { details?: { toUser?: { text?: unknown } } } };
  return toolName === "message_user" && typeof result?.details?.toUser?.text === "string";
}

// The same of a session entry, for a result a compaction took out of the chat.
function spokeInEntry(entry: { type: string; message?: unknown }): boolean {
  const message = entry.message as { role?: string; toolName?: string; details?: { toUser?: { text?: unknown } } } | undefined;
  return entry.type === "message" && message?.role === "toolResult" && message.toolName === "message_user" && typeof message.details?.toUser?.text === "string";
}

// A failure is recovered when its turn goes on before the next user input.
function recovered(children: Component[], index: number): boolean {
  for (let i = index + 1; i < children.length; i++) {
    const child = children[i];
    if (isUserInput(child)) return false;
    if (child instanceof ToolExecutionComponent) return true;
    if (child instanceof AssistantMessageComponent && (child as unknown as AssistantView).lastMessage) return true;
  }
  return false;
}

function compactTranscript(mode: DisplayMode, getTheme: () => Theme): () => void {
  mode.setToolsExpanded(false);
  const chat = mode.chatContainer;
  const render = chat.render;
  const handleMouse = chat.handleMouse;
  const invalidate = chat.invalidate;
  const projection = new Container();
  const assistants = new WeakMap<Component, {
    texts: string[];
    stopReason: AssistantMessage["stopReason"];
    errorMessage: AssistantMessage["errorMessage"];
    isStreaming: boolean;
    outputPad: number;
    component: AssistantMessageComponent;
  }>();
  // When live replies were first seen finished; rebuilt ones carry their entry's time.
  const streamed = new WeakSet<Component>();
  const finished = new WeakMap<Component, number>();
  // Whether the current branch spoke to the user through message_user, and the last entry of it read for that.
  let spokeInBranch = false, read = 0, lastRead: unknown, leaf: string | null | undefined;

  chat.render = (width) => {
    projection.clear();
    const children = chat.children;
    const streaming = mode.session.isStreaming;
    // A finished turn keeps only its last assistant text; earlier ones fold with its steps. Once the agent has spoken to
    // the user through a tool, a turn keeps what it said that way, and all its assistant text folds.
    // Read from the branch too, for a result a compaction took out of the chat; another branch, as after /tree, from its start.
    // Only when the branch moved: reading it walks the whole history.
    const sessions = mode.session.sessionManager;
    if (sessions && sessions.getLeafId() !== leaf) {
      leaf = sessions.getLeafId();
      const branch = sessions.getBranch();
      if (branch[read - 1] !== lastRead) { read = 0; spokeInBranch = false; }
      spokeInBranch ||= branch.slice(read).some(spokeInEntry);
      read = branch.length;
      lastRead = branch.at(-1);
    }
    const spoken = spokeInBranch || children.some(spokenToUser);
    const folded = new Set<Component>();
    const starts = new Map<number, Turn>();
    const first: Turn = {};
    let last = first;
    let turn: Component[] = [], ended = true;
    const finish = () => { for (const child of spoken ? turn : turn.slice(0, -1)) folded.add(child); turn = []; };
    for (const [index, child] of children.entries()) {
      // A custom message after the agent replied and stopped, such as a notification, starts a turn of its own;
      // notifications before a reply share its turn.
      if (isUserInput(child) || (ended && last.end !== undefined && child instanceof CustomMessageComponent)) {
        finish();
        const stamp = child instanceof CustomMessageComponent ? (child as unknown as CustomView).message.timestamp : (child as unknown as { timestamp?: string | number }).timestamp;
        last = { start: stamp === undefined ? undefined : new Date(stamp).getTime() };
        starts.set(index, last);
        ended = false;
        continue;
      }
      const message = child instanceof AssistantMessageComponent ? (child as unknown as AssistantView).lastMessage : undefined;
      if (message) {
        ended = message.stopReason !== "toolUse";
        // Live user input has no timestamp; its first reply starts right after it.
        last.start ??= message.timestamp;
        const view = child as unknown as AssistantView & { timestamp?: string | number };
        if (view.isStreaming) streamed.add(child);
        else if (streamed.has(child) && !finished.has(child)) finished.set(child, Date.now());
        last.end = finished.get(child) ?? (view.timestamp === undefined ? message.timestamp : new Date(view.timestamp).getTime());
      }
      if (!message?.content.some((part) => part.type === "text" && part.text.trim())) continue;
      if (!FAILED.includes(message.stopReason) || recovered(children, index)) turn.push(child);
    }
    if (!streaming) finish();
    const running = streaming ? last : undefined;
    let current = starts.get(0) ?? first, timed = false;
    let steps = 0, retries = 0, notes = false, messages = false;
    let tools: string[] = [];
    const theme = getTheme();
    const key = keyText("app.tools.expand");
    // Tool names are dropped from the end, then elided, before the label is truncated.
    const rule = (head: string, retry = "", names: string[] = []) => {
      const hint = key ? theme.fg("muted", head || retry ? ", " : "") + theme.fg("dim", key) + theme.fg("muted", " to expand") : "";
      const label = (shown: string[]) => theme.fg("muted", head) + retry + theme.fg("muted", shown.length ? `: ${shown.join(", ")}` : "") + hint;
      // The rule is indented like Pi's text.
      const inner = Math.max(0, width - 2 * mode.outputPad);
      const room = Math.max(0, inner - 8);
      let text = label(names);
      for (let count = names.length - 1; count >= 0 && visibleWidth(text) > room; count--) text = label([...names.slice(0, count), "…"]);
      text = truncateToWidth(text, room);
      // Pi puts a blank line before summaries already.
      const gap = projection.children.at(-1) instanceof Spacer ? "" : "\n";
      const line = theme.fg("borderMuted", "─── ") + text + theme.fg("borderMuted", " ───");
      projection.addChild(new Text(`${gap}${truncateToWidth(line, inner)}`, mode.outputPad, 0));
    };
    // What a finished turn said through a tool shows after its one line, which folds all the rest of the turn.
    let kept: Component[] = [];
    const show = () => { for (const child of kept) projection.addChild(child); kept = []; };
    const fold = (force = false) => {
      // Steps of a turn without replies fold into the next turn's rule.
      if ((!steps && !retries && !notes) || (!force && current.end === undefined)) return show();
      let head = steps ? `${steps} step${steps > 1 ? "s" : ""}` : "";
      // The first line of a finished turn tells how long it took; Pi shows a running turn's activity itself.
      if (!timed && current !== running && current.start !== undefined && current.end !== undefined) {
        head = [`Worked for ${elapsed(current.end - current.start)}`, head].filter(Boolean).join(", ");
      }
      timed = true;
      const names = [...new Set(tools), ...(messages ? ["messages"] : [])];
      const retry = retries ? theme.fg("muted", head ? ", " : "") + theme.fg("warning", `${retries} ${retries > 1 ? "retries" : "retry"}`) : "";
      rule(head, retry, names);
      steps = retries = 0;
      notes = messages = false;
      tools = [];
      show();
    };
    for (const [index, child] of children.entries()) {
      const next = starts.get(index);
      if (next) {
        fold();
        current = next;
        timed = false;
      }
      if (spokenToUser(child)) {
        if (current === running) {
          fold();
          projection.addChild(child);
        } else kept.push(child);
        continue;
      }
      if (child instanceof ToolExecutionComponent) {
        steps++;
        tools.push((child as unknown as { toolName: string }).toolName);
        continue;
      }
      if (child instanceof BranchSummaryMessageComponent || child instanceof CompactionSummaryMessageComponent) {
        fold(true);
        rule(child instanceof BranchSummaryMessageComponent ? "Branch summary" : "Compaction summary");
        continue;
      }
      if (child instanceof CustomMessageComponent && !isUserInput(child)) {
        steps++;
        messages = true;
        continue;
      }
      if (child instanceof AssistantMessageComponent) {
        const source = child as unknown as AssistantView;
        const message = source.lastMessage;
        if (!message) continue;
        const content = message.content.filter((part): part is TextContent => part.type === "text" && !!part.text.trim());
        const failed = FAILED.includes(message.stopReason);
        const retried = failed && recovered(children, index);
        if (!content.length && (!failed || retried)) {
          if (retried) retries++;
          continue;
        }
        if (folded.has(child)) {
          notes = true;
          if (retried) retries++;
          continue;
        }
        fold();
        // A retried failure keeps its text but not its error.
        const stopReason = retried ? "stop" : message.stopReason;
        const errorMessage = retried ? undefined : message.errorMessage;
        const { isStreaming, outputPad } = source;
        let cached = assistants.get(child);
        if (!cached || cached.stopReason !== stopReason || cached.errorMessage !== errorMessage
          || cached.isStreaming !== isStreaming || cached.outputPad !== outputPad
          || cached.texts.length !== content.length || content.some((part, i) => part.text !== cached!.texts[i])) {
          const component = cached?.outputPad === outputPad
            ? cached.component
            : new AssistantMessageComponent(undefined, true, source.markdownTheme, "", outputPad, source.markdownTransformers);
          const shown = { ...message, content, stopReason, errorMessage };
          component.updateContent(shown, isStreaming);
          cached = { texts: content.map((part) => part.text), stopReason, errorMessage, isStreaming, outputPad, component };
          assistants.set(child, cached);
        }
        projection.addChild(cached.component);
        if (retried) retries++;
      } else {
        if (!next) fold();
        projection.addChild(child);
      }
    }
    fold(true);
    return projection.render(width);
  };
  chat.handleMouse = (event) => projection.handleMouse(event);
  chat.invalidate = () => {
    invalidate.call(chat);
    projection.invalidate();
  };
  return () => {
    chat.render = render;
    chat.handleMouse = handleMouse;
    chat.invalidate = invalidate;
  };
}

// Each mode's view, kept across reinstalls: `/reload` rebuilds the chat before the new install.
const VIEWS = Symbol.for("pi-custom.transcript-display.views");

export function installTranscriptDisplay(prototype: DisplayPrototype, getTheme: () => Theme): () => void {
  const original = prototype.toggleToolOutputExpansion;
  const compact = new Map<DisplayMode, () => void>();
  const initialized = new WeakSet<DisplayMode>();
  const views = (prototype as { [VIEWS]?: Map<DisplayMode, boolean> })[VIEWS] ??= new Map();
  for (const [mode, compacted] of views) {
    initialized.add(mode);
    if (compacted) compact.set(mode, compactTranscript(mode, getTheme));
  }
  views.clear();
  const restoreRenderers = (["renderInitialMessages", "rebuildChatFromMessages"] as const).map((name) => {
    const render = prototype[name];
    function wrapped(this: DisplayMode) {
      if (!initialized.has(this)) {
        initialized.add(this);
        compact.set(this, compactTranscript(this, getTheme));
      }
      return render.call(this);
    }
    prototype[name] = wrapped;
    return () => { if (prototype[name] === wrapped) prototype[name] = render; };
  });
  function toggle(this: DisplayMode) {
    const showStatus = this.showStatus;
    this.showStatus = () => {};
    try {
      const restore = compact.get(this);
      if (restore) {
        restore();
        compact.delete(this);
        this.setToolsExpanded(false);
      } else if (this.toolOutputExpanded) {
        compact.set(this, compactTranscript(this, getTheme));
      } else {
        original.call(this);
      }
    } finally {
      this.showStatus = showStatus;
    }
    this.ui.requestRender(true);
  }
  prototype.toggleToolOutputExpansion = toggle;
  return () => {
    for (const [mode, restore] of compact) {
      views.set(mode, true);
      restore();
    }
    compact.clear();
    for (const restore of restoreRenderers) restore();
    if (prototype.toggleToolOutputExpansion === toggle) prototype.toggleToolOutputExpansion = original;
  };
}

