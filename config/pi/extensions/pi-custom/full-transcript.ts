// Show earlier compaction sections in the TUI without changing model context.
//
// In fullscreen mode, scrolling to the top of the transcript while idle
// automatically loads the previous compaction section and preserves the
// viewport position.

type RenderMethod = (this: TranscriptMode, ...args: unknown[]) => unknown;

interface TranscriptEntry {
  id?: string;
  type?: string;
}

interface TranscriptSessionManager {
  buildContextEntries(): TranscriptEntry[];
  getBranch(): TranscriptEntry[];
}

interface TranscriptScrollView {
  readonly scrollTop: number;
  contentHeight?: number;
  scrollBy(lines: number): unknown;
  scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): unknown;
  scrollToStart(): unknown;
  updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void;
}

interface TranscriptMode {
  sessionManager: TranscriptSessionManager;
  session?: { isStreaming?: boolean; isCompacting?: boolean };
  streamingComponent?: unknown;
  renderer?: { mode?: string };
  transcriptScrollView?: TranscriptScrollView;
  rebuildChatFromMessages(): unknown;
}

interface TranscriptRendererPrototype {
  renderInitialMessages: RenderMethod;
  rebuildChatFromMessages: RenderMethod;
}

function restoreProperty<T extends object, K extends keyof T>(
  target: T,
  key: K,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else delete target[key];
}

function renderWithEntries(
  mode: TranscriptMode,
  original: RenderMethod,
  args: unknown[],
  entries: TranscriptEntry[],
): unknown {
  const manager = mode.sessionManager;
  const ownDescriptor = Object.getOwnPropertyDescriptor(manager, "buildContextEntries");

  Object.defineProperty(manager, "buildContextEntries", {
    configurable: true,
    value: () => entries,
    writable: true,
  });
  try {
    return original.apply(mode, args);
  } finally {
    restoreProperty(manager, "buildContextEntries", ownDescriptor);
  }
}

function compactionIndicesOf(branch: TranscriptEntry[]): number[] {
  const indices: number[] = [];
  for (const [index, entry] of branch.entries()) {
    if (entry.type === "compaction") indices.push(index);
  }
  return indices;
}

function hasEarlierEntries(manager: TranscriptSessionManager, olderSections: number): boolean {
  const indices = compactionIndicesOf(manager.getBranch());
  const currentStart = indices.at(-(olderSections + 1)) ?? 0;
  return currentStart > 0;
}

function expandedEntries(
  manager: TranscriptSessionManager,
  olderSections: number,
): TranscriptEntry[] | undefined {
  if (olderSections === 0) return undefined;
  const branch = manager.getBranch();
  const start = compactionIndicesOf(branch).at(-(olderSections + 1)) ?? 0;
  return branch.slice(start);
}

function isBusy(mode: TranscriptMode): boolean {
  return Boolean(mode.session?.isStreaming || mode.session?.isCompacting || mode.streamingComponent);
}

export function installTranscriptHistory(
  prototype: TranscriptRendererPrototype,
): () => void {
  const originalInitial = prototype.renderInitialMessages;
  const originalRebuild = prototype.rebuildChatFromMessages;
  let olderSections = 0;
  let activeMode: TranscriptMode | undefined;
  let hookedScroll: TranscriptScrollView | undefined;
  let unhookScroll: (() => void) | undefined;
  let restoreLayout: (() => void) | undefined;
  let loading = false;

  const loadOlderAtTop = (mode: TranscriptMode, scroll: TranscriptScrollView) => {
    if (loading || restoreLayout || mode.renderer?.mode !== "fullscreen" || isBusy(mode)) return;
    if (!hasEarlierEntries(mode.sessionManager, olderSections)) return;
    loading = true;
    try {
      const height = scroll.contentHeight ?? 0;
      const top = scroll.scrollTop;
      olderSections += 1;
      const layoutDescriptor = Object.getOwnPropertyDescriptor(scroll, "updateLayout");
      const origLayout = scroll.updateLayout;
      const cleanupLayout = () => {
        restoreLayout = undefined;
        restoreProperty(scroll, "updateLayout", layoutDescriptor);
      };
      restoreLayout = cleanupLayout;
      scroll.updateLayout = (contentHeight, viewportHeight, requestRender) => {
        origLayout.call(scroll, contentHeight, viewportHeight, requestRender);
        cleanupLayout();
        if (activeMode === mode && mode.renderer?.mode === "fullscreen") {
          loading = true;
          try {
            scroll.scrollTo(top + contentHeight - height, { disableFollow: true });
          } finally {
            loading = false;
          }
        }
      };
      mode.rebuildChatFromMessages();
    } finally {
      loading = false;
    }
  };

  const attachScroll = (mode: TranscriptMode) => {
    const scroll = mode.transcriptScrollView;
    if (!scroll || scroll === hookedScroll) return;
    unhookScroll?.();

    const scrollByDesc = Object.getOwnPropertyDescriptor(scroll, "scrollBy");
    const scrollToDesc = Object.getOwnPropertyDescriptor(scroll, "scrollTo");
    const scrollToStartDesc = Object.getOwnPropertyDescriptor(scroll, "scrollToStart");
    const origScrollBy = scroll.scrollBy;
    const origScrollTo = scroll.scrollTo;
    const origScrollToStart = scroll.scrollToStart;

    scroll.scrollBy = (lines) => {
      const moved = origScrollBy.call(scroll, lines);
      if (Number(lines) < 0 && scroll.scrollTop === 0) loadOlderAtTop(mode, scroll);
      return moved;
    };
    scroll.scrollTo = (scrollTop, options) => {
      const moved = origScrollTo.call(scroll, scrollTop, options);
      if (scroll.scrollTop === 0) loadOlderAtTop(mode, scroll);
      return moved;
    };
    scroll.scrollToStart = () => {
      const moved = origScrollToStart.call(scroll);
      if (scroll.scrollTop === 0) loadOlderAtTop(mode, scroll);
      return moved;
    };

    hookedScroll = scroll;
    unhookScroll = () => {
      restoreLayout?.();
      restoreProperty(scroll, "scrollBy", scrollByDesc);
      restoreProperty(scroll, "scrollTo", scrollToDesc);
      restoreProperty(scroll, "scrollToStart", scrollToStartDesc);
      hookedScroll = undefined;
      unhookScroll = undefined;
    };
  };

  const render = (mode: TranscriptMode, original: RenderMethod, args: unknown[]) => {
    activeMode = mode;
    attachScroll(mode);
    if (mode.renderer?.mode !== "fullscreen") {
      olderSections = 0;
      restoreLayout?.();
    }
    const entries = expandedEntries(mode.sessionManager, olderSections);
    return entries
      ? renderWithEntries(mode, original, args, entries)
      : original.apply(mode, args);
  };

  const renderInitialMessages: RenderMethod = function (...args) {
    olderSections = 0;
    restoreLayout?.();
    return render(this, originalInitial, args);
  };

  const rebuildChatFromMessages: RenderMethod = function (...args) {
    return render(this, originalRebuild, args);
  };

  prototype.renderInitialMessages = renderInitialMessages;
  prototype.rebuildChatFromMessages = rebuildChatFromMessages;

  return () => {
    unhookScroll?.();
    activeMode = undefined;
    if (prototype.renderInitialMessages === renderInitialMessages) {
      prototype.renderInitialMessages = originalInitial;
    }
    if (prototype.rebuildChatFromMessages === rebuildChatFromMessages) {
      prototype.rebuildChatFromMessages = originalRebuild;
    }
  };
}
