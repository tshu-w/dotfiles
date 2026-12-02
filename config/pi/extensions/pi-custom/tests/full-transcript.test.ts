import assert from "node:assert/strict";
import test from "node:test";
import { installTranscriptHistory } from "../full-transcript.ts";

interface Entry {
  id: string;
  type: string;
}

class FakeScrollView {
  currentScrollTop = 0;
  contentHeight = 0;
  viewportHeight = 10;
  lastScrollToOptions?: { disableFollow?: boolean };

  get scrollTop() {
    return this.currentScrollTop;
  }

  scrollBy(lines: number) {
    const max = Math.max(0, this.contentHeight - this.viewportHeight);
    this.currentScrollTop = Math.max(0, Math.min(max, this.currentScrollTop + lines));
    return 0;
  }

  scrollTo(scrollTop: number, options?: { disableFollow?: boolean }) {
    const max = Math.max(0, this.contentHeight - this.viewportHeight);
    this.currentScrollTop = Math.max(0, Math.min(max, scrollTop));
    this.lastScrollToOptions = options;
  }

  scrollToStart() {
    this.currentScrollTop = 0;
  }

  updateLayout(contentHeight: number, viewportHeight: number, _requestRender: () => void) {
    this.contentHeight = contentHeight;
    this.viewportHeight = viewportHeight;
  }
}

interface FakeMode {
  sessionManager: {
    buildContextEntries(): Entry[];
    getBranch(): Entry[];
  };
  session: { isStreaming: boolean; isCompacting: boolean };
  streamingComponent?: unknown;
  renderer: { mode: string };
  transcriptScrollView: FakeScrollView;
  rendered?: Entry[];
  rebuilds: number;
  rebuildChatFromMessages(): void;
}

function createFixture(rendererMode = "fullscreen") {
  const prototype = {
    renderInitialMessages(this: FakeMode) {
      this.rendered = this.sessionManager.buildContextEntries();
      this.transcriptScrollView.updateLayout(this.rendered.length * 10, 10, () => {});
      this.transcriptScrollView.currentScrollTop = Math.max(0, this.transcriptScrollView.contentHeight - 10);
    },
    rebuildChatFromMessages(this: FakeMode) {
      this.rebuilds += 1;
      this.rendered = this.sessionManager.buildContextEntries();
    },
  };
  const mode = Object.create(prototype) as FakeMode;
  const beforeFirst = { id: "before-first", type: "message" };
  const first = { id: "first", type: "compaction" };
  const betweenFirstAndSecond = { id: "between-1-2", type: "message" };
  const second = { id: "second", type: "compaction" };
  const betweenSecondAndLatest = { id: "between-2-3", type: "message" };
  const latestSummary = { id: "latest-summary", type: "compaction" };
  const kept = { id: "kept", type: "message" };
  const latest = { id: "new", type: "message" };
  const compacted = [latestSummary, kept, latest];
  const full = [
    beforeFirst,
    first,
    betweenFirstAndSecond,
    second,
    betweenSecondAndLatest,
    latestSummary,
    kept,
    latest,
  ];
  mode.session = { isStreaming: false, isCompacting: false };
  mode.renderer = { mode: rendererMode };
  mode.transcriptScrollView = new FakeScrollView();
  mode.rebuilds = 0;
  mode.sessionManager = Object.create({
    buildContextEntries: () => compacted,
    getBranch: () => full,
  }) as FakeMode["sessionManager"];
  return { prototype, mode, compacted, full };
}

test("fullscreen scroll to top loads one older section per layout and preserves viewport position", () => {
  const { prototype, mode, compacted, full } = createFixture();
  const originalBuilder = mode.sessionManager.buildContextEntries;
  const restore = installTranscriptHistory(prototype as Parameters<typeof installTranscriptHistory>[0]);
  prototype.renderInitialMessages.call(mode);
  assert.deepEqual(mode.rendered, compacted);
  assert.equal(mode.transcriptScrollView.contentHeight, 30);

  // Scrolling up to top loads one older section; a second scroll before layout is ignored.
  mode.transcriptScrollView.scrollBy(-50);
  mode.transcriptScrollView.scrollBy(-50);
  assert.equal(mode.rebuilds, 1);
  assert.deepEqual(mode.rendered, full.slice(3));
  assert.equal(mode.sessionManager.buildContextEntries, originalBuilder);

  // Next layout preserves the previous top line (0 + 50 - 30 = 20) with follow disabled.
  mode.transcriptScrollView.updateLayout(50, 10, () => {});
  assert.equal(mode.transcriptScrollView.scrollTop, 20);
  assert.deepEqual(mode.transcriptScrollView.lastScrollToOptions, { disableFollow: true });

  // Reaching top again via scrollToStart loads the next older section (indices 1..7).
  mode.transcriptScrollView.scrollToStart();
  assert.deepEqual(mode.rendered, full.slice(1));
  mode.transcriptScrollView.updateLayout(70, 10, () => {});
  assert.equal(mode.transcriptScrollView.scrollTop, 20);

  // Reaching top again via scrollTo(0) loads the earliest entries (indices 0..7).
  mode.transcriptScrollView.scrollTo(0);
  assert.deepEqual(mode.rendered, full);
  mode.transcriptScrollView.updateLayout(80, 10, () => {});
  assert.equal(mode.transcriptScrollView.scrollTop, 10);

  // Already at the beginning: scrolling to top does not rebuild again.
  const rebuildsAtStart = mode.rebuilds;
  mode.transcriptScrollView.scrollToStart();
  assert.equal(mode.rebuilds, rebuildsAtStart);

  // Re-initializing (e.g. session switch) resets to recent.
  prototype.renderInitialMessages.call(mode);
  assert.deepEqual(mode.rendered, compacted);

  restore();
  assert.equal(Object.hasOwn(mode.transcriptScrollView, "scrollBy"), false);
  assert.equal(Object.hasOwn(mode.transcriptScrollView, "scrollTo"), false);
  assert.equal(Object.hasOwn(mode.transcriptScrollView, "scrollToStart"), false);
});

test("skips loading while streaming or compacting, and resets when leaving fullscreen", () => {
  const { prototype, mode, compacted, full } = createFixture();
  const restore = installTranscriptHistory(prototype as Parameters<typeof installTranscriptHistory>[0]);
  prototype.renderInitialMessages.call(mode);

  mode.session.isStreaming = true;
  mode.transcriptScrollView.scrollToStart();
  assert.deepEqual(mode.rendered, compacted);
  assert.equal(mode.rebuilds, 0);

  mode.session.isStreaming = false;
  mode.session.isCompacting = true;
  mode.transcriptScrollView.scrollToStart();
  assert.equal(mode.rebuilds, 0);

  mode.session.isCompacting = false;
  mode.streamingComponent = {};
  mode.transcriptScrollView.scrollToStart();
  assert.equal(mode.rebuilds, 0);

  // Once idle, scrolling up loads older history.
  mode.streamingComponent = undefined;
  mode.transcriptScrollView.scrollToStart();
  assert.deepEqual(mode.rendered, full.slice(3));
  mode.transcriptScrollView.updateLayout(50, 10, () => {});

  // Leaving fullscreen resets expanded history on rebuild.
  mode.renderer.mode = "regular";
  prototype.rebuildChatFromMessages.call(mode);
  assert.deepEqual(mode.rendered, compacted);
  mode.transcriptScrollView.scrollToStart();
  assert.deepEqual(mode.rendered, compacted);

  // Returning to fullscreen with short content: scrolling down must not load older.
  mode.renderer.mode = "fullscreen";
  mode.transcriptScrollView.updateLayout(5, 10, () => {});
  mode.transcriptScrollView.currentScrollTop = 0;
  const rebuildsBeforeDown = mode.rebuilds;
  mode.transcriptScrollView.scrollBy(3);
  assert.equal(mode.rebuilds, rebuildsBeforeDown);
  restore();
});
