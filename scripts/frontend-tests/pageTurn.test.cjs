// Exercises the live production swipe-to-page path: real imageInteractions.ts
// wired directly through the real compiled EpubReader.tsx component.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const ts = require('typescript');
const { test } = require('node:test');

const buildRoot = process.env.FRONTEND_TEST_BUILD_DIR;
if (!buildRoot) {
  throw new Error('FRONTEND_TEST_BUILD_DIR is required; run through scripts/test-frontend.mjs --reader');
}

const realImageInteractions = require(
  path.join(buildRoot, 'compiled/features/reader/engine/imageInteractions.js'),
);

const tick = () => new Promise((resolve) => setImmediate(resolve));

function sameDeps(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

function findOverlayNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findOverlayNode(child);
      if (hit) return hit;
    }
    return null;
  }
  if (node.props && Object.prototype.hasOwnProperty.call(node.props, 'data-reader-page-turn')) {
    return node;
  }
  return node.props?.children ? findOverlayNode(node.props.children) : null;
}

function makeSettings(flow = 'paginated') {
  return {
    theme: 'light',
    font_family: 'publisher',
    font_size_px: 18,
    line_height_multiplier: 1.6,
    paragraph_spacing_multiplier: 1,
    text_indent_em: 2,
    margin_top_px: 24,
    margin_bottom_px: 24,
    margin_left_percent: 8,
    margin_right_percent: 8,
    max_column_width_px: 720,
    flow,
    spread: 'auto',
    updated_at: 1,
  };
}

async function mountLiveReader({ bookId = 'book-A', flow = 'paginated' } = {}) {
  const savedGlobals = {
    window: global.window,
    document: global.document,
    MutationObserver: global.MutationObserver,
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame,
    DateNow: Date.now,
  };

  let now = 10_000;
  Date.now = () => now;

  let nextTimerId = 0;
  const timers = new Map();
  const windowListeners = new Map();
  const viewportListeners = new Map();
  const docListeners = new Map();
  const rootUrl = `http://epub.localhost/book/${bookId}/`;

  const viewport = {
    getBoundingClientRect: () => ({ left: 0, width: 400 }),
    addEventListener: (name, fn) => viewportListeners.set(name, fn),
    removeEventListener: (name, fn) => {
      if (viewportListeners.get(name) === fn) viewportListeners.delete(name);
    },
  };

  const iframeDoc = {
    baseURI: `${rootUrl}OEBPS/Text/chapter.xhtml`,
    images: [],
    querySelector: () => null,
    querySelectorAll: () => [],
    getSelection: () => ({ toString: () => '' }),
    addEventListener: (name, fn) => docListeners.set(name, fn),
    removeEventListener: (name, fn) => {
      if (docListeners.get(name) === fn) docListeners.delete(name);
    },
  };
  const iframeWindow = {
    innerWidth: 400,
    frameElement: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    setTimeout: (fn, delay) => {
      const id = ++nextTimerId;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
  };

  const renditionHandlers = new Map();
  const rendition = {
    getContents: () => [{ document: iframeDoc, window: iframeWindow }],
    on: (name, fn) => renditionHandlers.set(name, fn),
    off: (name, fn) => {
      if (renditionHandlers.get(name) === fn) renditionHandlers.delete(name);
    },
  };

  const hostDocument = {
    activeElement: null,
    getElementById: (id) => (id === 'epub-reader-viewport' ? viewport : null),
    getSelection: () => ({ toString: () => '' }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  global.document = hostDocument;
  global.window = {
    innerWidth: 400,
    innerHeight: 800,
    document: hostDocument,
    setTimeout: (fn, delay) => {
      const id = ++nextTimerId;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    addEventListener: (name, fn) => windowListeners.set(name, fn),
    removeEventListener: (name, fn) => {
      if (windowListeners.get(name) === fn) windowListeners.delete(name);
    },
  };
  global.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  global.requestAnimationFrame = () => 1;
  global.cancelAnimationFrame = () => {};

  const calls = { next: 0, prev: 0 };
  const settings = makeSettings(flow);
  const storeState = {
    bookId,
    rendition,
    open: async () => {},
    close: () => {},
    nextPage: () => { calls.next += 1; },
    prevPage: () => { calls.prev += 1; },
    currentPage: 1,
    totalPages: 5,
    isLoading: false,
    error: null,
    toc: [],
    currentChapterHref: null,
    readingSettings: settings,
    searchResults: [],
    isSearching: false,
    hasSearched: false,
    searchError: null,
    searchLimited: false,
    goToHref: () => {},
    searchCurrentBook: async () => {},
    applyReadingSettings: async () => {},
    reflowViewport: async () => {},
    toggleFullscreen: async () => false,
    exitFullscreen: async () => false,
    notes: [],
    pendingSelection: null,
    clickedNote: null,
    loadNotes: async () => {},
    setPendingSelection: () => {},
    setClickedNote: () => {},
    addNote: async () => {},
    editNote: async () => {},
    removeNote: async () => {},
    jumpToNote: () => {},
  };
  const useReaderStore = () => storeState;
  useReaderStore.getState = () => storeState;

  // Minimal deterministic React hook runtime for mounting the real EpubReader.
  const hooks = [];
  let cursor = 0;
  let rendering = false;
  let rerenderPending = false;
  let mounted = true;
  let lastTree = null;
  let overlayElement = null;
  let overlayRef = null;
  const pendingEffects = [];

  const reactRuntime = {
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) {
        hooks[index] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (value) => {
        const next = typeof value === 'function' ? value(hooks[index]) : value;
        if (Object.is(hooks[index], next)) return;
        hooks[index] = next;
        if (mounted) scheduleRender();
      };
      return [hooks[index], setState];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: initial };
      return hooks[index];
    },
    useCallback(fn, deps) {
      const index = cursor++;
      const prev = hooks[index];
      if (!prev || !sameDeps(prev.deps, deps)) {
        hooks[index] = { fn, deps };
      }
      return hooks[index].fn;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const prev = hooks[index];
      if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
        pendingEffects.push({ index, effect, deps, prevCleanup: prev?.cleanup });
      }
    },
  };
  const jsxFactory = (type, props, key) => ({ type, props: props ?? {}, key });
  const jsxRuntime = { jsx: jsxFactory, jsxs: jsxFactory, Fragment: 'Fragment' };

  const sourcePath = process.env.FRONTEND_TEST_EPUB_READER_SOURCE
    || path.resolve(__dirname, '../../src/features/reader/EpubReader.tsx');
  const compiledReader = new Module(sourcePath, module);
  compiledReader.require = (id) => {
    if (id === 'react') return reactRuntime;
    if (id === 'react/jsx-runtime') return jsxRuntime;
    if (id === './engine/imageInteractions') return realImageInteractions;
    if (id === '../../stores/readerStore') return { useReaderStore };
    if (id === '../../lib/tauri') {
      return {
        getReadingSettings: async () => ({ effective: settings, global: settings, book_override: null }),
        saveBookReadingSettings: async () => settings,
        saveGlobalReadingSettings: async () => settings,
        clearBookReadingSettings: async () => {},
        saveBookImage: async () => true,
      };
    }
    if (id === './engine/reflow') {
      return { readingBackground: () => '#f7f6f2', readingThemeVariables: () => ({}) };
    }
    if (id === './engine/highlights') {
      return {
        clearActiveSelection: () => {},
        installHighlightEngine: () => () => {},
        NOTE_COLORS: ['#f59e0b'],
      };
    }
    if (id === './engine/keyboard') {
      return {
        ignoreReaderShortcut: () => false,
        installReaderKeyboard: () => () => {},
        isReaderPageKey: () => false,
      };
    }
    if (id === './useReadingActivity') return { useReadingActivity: () => {} };
    if (id === './settingsPersistence') return { queueSettingsWrite: (fn) => fn() };
    if (id === './ImageViewer') return { ImageViewer: () => null };
    if (id === './ReaderChrome') return { ReaderChrome: () => null };
    if (id === './ReaderSettingsPanel') return { ReaderSettingsPanel: () => null };
    if (id === './NotesPanel') return { NotesPanel: () => null };
    if (id === './AnnotationMenu') {
      return { NoteEditorModal: () => null, NoteMenu: () => null, SelectionMenu: () => null };
    }
    throw new Error(`Unexpected EpubReader runtime import: ${id}`);
  };
  compiledReader._compile(
    ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    }).outputText,
    sourcePath,
  );
  const { EpubReader } = compiledReader.exports;

  const props = { bookId, bookTitle: 'Test', epubRootUrl: rootUrl, onClose: () => {} };

  function renderOnce() {
    cursor = 0;
    pendingEffects.length = 0;
    lastTree = EpubReader(props);
    const overlay = findOverlayNode(lastTree);
    if (overlay && overlay.props.ref) {
      if (!overlayElement) {
        overlayElement = {
          style: {
            props: {},
            setProperty(name, value) { this.props[name] = value; },
          },
        };
      }
      overlayRef = overlay.props.ref;
      overlayRef.current = overlayElement;
    } else if (overlayRef) {
      overlayRef.current = null;
      overlayElement = null;
    }
    const effectsToRun = pendingEffects.splice(0, pendingEffects.length);
    for (const item of effectsToRun) {
      if (typeof item.prevCleanup === 'function') item.prevCleanup();
      const cleanup = item.effect();
      hooks[item.index] = { deps: item.deps, cleanup };
    }
  }

  function scheduleRender() {
    if (rendering) {
      rerenderPending = true;
      return;
    }
    rendering = true;
    try {
      do {
        rerenderPending = false;
        renderOnce();
      } while (rerenderPending && mounted);
    } finally {
      rendering = false;
    }
  }

  scheduleRender();
  // Let getReadingSettings resolve so settingsDraftRef holds the live flow setting.
  await tick();

  const textTarget = { tagName: 'P', closest: () => null };
  const makePointerEvent = (x, y) => ({
    pointerType: 'touch',
    pointerId: 1,
    clientX: x,
    clientY: y,
    target: textTarget,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
  });

  const dispatch = (name, x = 0, y = 0) => {
    const handler = docListeners.get(name);
    if (!handler) return null;
    const event = makePointerEvent(x, y);
    handler(event);
    return event;
  };

  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    for (const hook of hooks) {
      if (hook && typeof hook.cleanup === 'function') hook.cleanup();
    }
  };

  const dispose = () => {
    try {
      unmount();
    } finally {
      global.window = savedGlobals.window;
      global.document = savedGlobals.document;
      global.MutationObserver = savedGlobals.MutationObserver;
      global.requestAnimationFrame = savedGlobals.requestAnimationFrame;
      global.cancelAnimationFrame = savedGlobals.cancelAnimationFrame;
      Date.now = savedGlobals.DateNow;
    }
  };

  return {
    calls,
    storeState,
    docListeners,
    timers,
    advanceTime: (ms) => { now += ms; },
    flushTimers: () => {
      const queued = [...timers.entries()];
      timers.clear();
      for (const [, entry] of queued) entry.fn();
    },
    overlay: () => findOverlayNode(lastTree),
    overlayEdgePosition: () => overlayElement?.style.props['--reader-page-turn-edge-position'] ?? null,
    dispatch,
    unmount,
    dispose,
  };
}

test('committed touch swipes drive live EpubReader overlay and turn exactly one page per gesture', async () => {
  const reader = await mountLiveReader();
  try {
    // Left swipe past SWIPE_MIN_DISTANCE_PX (48px) commits nextPage once.
    reader.dispatch('pointerdown', 320, 200);
    reader.dispatch('pointermove', 240, 202);
    assert.equal(reader.overlay()?.props['data-reader-page-turn'], 'next');
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'dragging');
    assert.equal(reader.calls.next, 0, 'drag must not commit a page turn before release');
    assert.equal(reader.calls.prev, 0);

    reader.dispatch('pointermove', 200, 203);
    assert.equal(reader.overlayEdgePosition(), '70%', 'subsequent drag updates live edge CSS var');
    assert.equal(reader.calls.next, 0);

    const release = reader.dispatch('pointerup', 200, 203);
    assert.equal(release.defaultPrevented, true);
    assert.equal(reader.overlay()?.props['data-reader-page-turn'], 'next');
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'settling');
    assert.equal(reader.calls.next, 1, 'committed left swipe must call nextPage exactly once');
    assert.equal(reader.calls.prev, 0);

    // A second swipe inside PAGE_TURN_LOCK_MS (360ms) is locked out and cancels cleanly.
    reader.advanceTime(100);
    reader.dispatch('pointerdown', 320, 200);
    reader.dispatch('pointermove', 200, 200);
    reader.dispatch('pointerup', 200, 200);
    assert.equal(reader.calls.next, 1, 'lock window must block duplicate turns');
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'canceling');

    reader.flushTimers();
    assert.equal(reader.overlay(), null, 'settling/canceling timer clears overlay');

    // Right swipe past threshold after lock window commits prevPage once.
    reader.advanceTime(400);
    reader.dispatch('pointerdown', 80, 200);
    reader.dispatch('pointermove', 200, 200);
    assert.equal(reader.overlay()?.props['data-reader-page-turn'], 'previous');
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'dragging');
    reader.dispatch('pointerup', 200, 200);
    assert.equal(reader.overlay()?.props['data-reader-page-turn'], 'previous');
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'settling');
    assert.equal(reader.calls.prev, 1, 'committed right swipe must call prevPage exactly once');
    assert.equal(reader.calls.next, 1);

    reader.flushTimers();
    assert.equal(reader.overlay(), null);
  } finally {
    reader.dispose();
  }
});

test('short drags, pointercancel, vertical drags and scrolled flow cancel without turning pages', async () => {
  const reader = await mountLiveReader({ flow: 'paginated' });
  try {
    // 1. Short horizontal drag (< 48px) cancels on release.
    reader.dispatch('pointerdown', 320, 200);
    reader.dispatch('pointermove', 290, 200);
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'dragging');
    reader.dispatch('pointerup', 290, 200);
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'canceling');
    assert.deepEqual(reader.calls, { next: 0, prev: 0 });
    reader.flushTimers();
    assert.equal(reader.overlay(), null);

    // 2. pointercancel mid-drag cancels without turning.
    reader.dispatch('pointerdown', 320, 200);
    reader.dispatch('pointermove', 200, 200);
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'dragging');
    reader.dispatch('pointercancel');
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'canceling');
    assert.deepEqual(reader.calls, { next: 0, prev: 0 });
    reader.flushTimers();
    assert.equal(reader.overlay(), null);

    // 3. Vertical scroll gesture never navigates.
    reader.dispatch('pointerdown', 200, 200);
    reader.dispatch('pointermove', 180, 260);
    reader.dispatch('pointerup', 180, 260);
    assert.deepEqual(reader.calls, { next: 0, prev: 0 });
  } finally {
    reader.dispose();
  }

  // 4. Scrolled flow disables horizontal swipe pagination completely.
  const scrolled = await mountLiveReader({ flow: 'scrolled' });
  try {
    scrolled.dispatch('pointerdown', 320, 200);
    scrolled.dispatch('pointermove', 160, 200);
    scrolled.dispatch('pointerup', 160, 200);
    assert.equal(scrolled.overlay(), null);
    assert.deepEqual(scrolled.calls, { next: 0, prev: 0 });
  } finally {
    scrolled.dispose();
  }
});

test('stale interaction guard blocks late swipe commits after book switch, rendition replacement or unmount', async () => {
  const reader = await mountLiveReader({ bookId: 'book-A' });
  try {
    // 1. Switching active book in store invalidates in-flight iframe swipe before release.
    reader.dispatch('pointerdown', 320, 200);
    reader.dispatch('pointermove', 200, 200);
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'dragging');
    reader.storeState.bookId = 'book-B';
    reader.dispatch('pointerup', 200, 200);
    assert.deepEqual(reader.calls, { next: 0, prev: 0 }, 'stale book session must not turn pages');
    assert.equal(reader.overlay()?.props['data-reader-page-turn-phase'], 'dragging', 'stale commit must not enter settling');

    // 2. Replacing rendition in store invalidates late iframe events.
    reader.advanceTime(400);
    reader.storeState.bookId = 'book-A';
    reader.storeState.rendition = { getContents: () => [], on: () => {}, off: () => {} };
    reader.dispatch('pointerdown', 320, 200);
    reader.dispatch('pointermove', 200, 200);
    reader.dispatch('pointerup', 200, 200);
    assert.deepEqual(reader.calls, { next: 0, prev: 0 }, 'retired rendition must not turn pages');

    // 3. Unmounting EpubReader detaches all iframe listeners and blocks further events.
    reader.unmount();
    assert.equal(reader.docListeners.size, 0, 'unmount must remove all iframe interaction listeners');
    reader.dispatch('pointerdown', 320, 200);
    reader.dispatch('pointermove', 200, 200);
    reader.dispatch('pointerup', 200, 200);
    assert.deepEqual(reader.calls, { next: 0, prev: 0 });
  } finally {
    reader.dispose();
  }
});
