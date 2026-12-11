type RenderMethod = (this: TranscriptMode, ...args: unknown[]) => unknown;
interface TranscriptEntry { id?: string; type?: string; }
interface TranscriptScrollView {
  readonly scrollTop: number; contentHeight?: number;
  scrollBy(lines: number): unknown; scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): unknown;
  scrollToStart(): unknown; updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void;
}
interface TranscriptMode {
  sessionManager: { buildContextEntries(): TranscriptEntry[]; getBranch(): TranscriptEntry[] };
  session?: { isStreaming?: boolean; isCompacting?: boolean }; streamingComponent?: unknown;
  renderer?: { mode?: string }; transcriptScrollView?: TranscriptScrollView; rebuildChatFromMessages(): unknown;
}
type TranscriptRendererPrototype = { renderInitialMessages: RenderMethod; rebuildChatFromMessages: RenderMethod };

const restoreProp = <T extends object, K extends keyof T>(t: T, k: K, d: PropertyDescriptor | undefined) => {
  if (d) Object.defineProperty(t, k, d); else delete t[k];
};

function sectionStart(branch: TranscriptEntry[], olderSections: number): number {
  let count = 0;
  for (let i = branch.length - 1; i >= 0; i--) if (branch[i]!.type === "compaction" && ++count === olderSections + 1) return i;
  return 0;
}

export function installTranscriptHistory(prototype: TranscriptRendererPrototype): () => void {
  const origInitial = prototype.renderInitialMessages, origRebuild = prototype.rebuildChatFromMessages;
  let olderSections = 0, loading = false, activeMode: TranscriptMode | undefined, hookedScroll: TranscriptScrollView | undefined;
  let unhookScroll: (() => void) | undefined, restoreLayout: (() => void) | undefined;

  const loadOlderAtTop = (mode: TranscriptMode, scroll: TranscriptScrollView) => {
    if (loading || restoreLayout || mode.renderer?.mode !== "fullscreen" || mode.session?.isStreaming || mode.session?.isCompacting || mode.streamingComponent) return;
    if (sectionStart(mode.sessionManager.getBranch(), olderSections) <= 0) return;
    loading = true;
    try {
      const height = scroll.contentHeight ?? 0, top = scroll.scrollTop, layoutDesc = Object.getOwnPropertyDescriptor(scroll, "updateLayout"), origLayout = scroll.updateLayout;
      olderSections += 1;
      const cleanup = () => { restoreLayout = undefined; restoreProp(scroll, "updateLayout", layoutDesc); };
      restoreLayout = cleanup;
      scroll.updateLayout = (contentHeight, viewportHeight, requestRender) => {
        origLayout.call(scroll, contentHeight, viewportHeight, requestRender);
        cleanup();
        if (activeMode === mode && mode.renderer?.mode === "fullscreen") {
          loading = true;
          try { scroll.scrollTo(top + contentHeight - height, { disableFollow: true }); } finally { loading = false; }
        }
      };
      mode.rebuildChatFromMessages();
    } finally { loading = false; }
  };

  const attachScroll = (mode: TranscriptMode) => {
    const scroll = mode.transcriptScrollView;
    if (!scroll || scroll === hookedScroll) return;
    unhookScroll?.();
    const saved = (["scrollBy", "scrollTo", "scrollToStart"] as const).map((name) => {
      const desc = Object.getOwnPropertyDescriptor(scroll, name), orig = scroll[name] as (...a: unknown[]) => unknown;
      (scroll as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        const moved = orig.apply(scroll, args);
        if ((name !== "scrollBy" || Number(args[0]) < 0) && scroll.scrollTop === 0) loadOlderAtTop(mode, scroll);
        return moved;
      };
      return [name, desc] as const;
    });
    hookedScroll = scroll;
    unhookScroll = () => { restoreLayout?.(); for (const [n, d] of saved) restoreProp(scroll, n, d); hookedScroll = unhookScroll = undefined; };
  };

  const render = (mode: TranscriptMode, original: RenderMethod, args: unknown[]) => {
    activeMode = mode; attachScroll(mode);
    if (mode.renderer?.mode !== "fullscreen") { olderSections = 0; restoreLayout?.(); }
    if (olderSections === 0) return original.apply(mode, args);
    const branch = mode.sessionManager.getBranch(), entries = branch.slice(sectionStart(branch, olderSections)), manager = mode.sessionManager;
    const ownDesc = Object.getOwnPropertyDescriptor(manager, "buildContextEntries");
    Object.defineProperty(manager, "buildContextEntries", { configurable: true, value: () => entries, writable: true });
    try { return original.apply(mode, args); } finally { restoreProp(manager, "buildContextEntries", ownDesc); }
  };

  const renderInitialMessages: RenderMethod = function (...args) { olderSections = 0; restoreLayout?.(); return render(this, origInitial, args); };
  const rebuildChatFromMessages: RenderMethod = function (...args) { return render(this, origRebuild, args); };
  prototype.renderInitialMessages = renderInitialMessages;
  prototype.rebuildChatFromMessages = rebuildChatFromMessages;
  return () => {
    unhookScroll?.(); activeMode = undefined;
    if (prototype.renderInitialMessages === renderInitialMessages) prototype.renderInitialMessages = origInitial;
    if (prototype.rebuildChatFromMessages === rebuildChatFromMessages) prototype.rebuildChatFromMessages = origRebuild;
  };
}
