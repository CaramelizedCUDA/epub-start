import type { Content, Location, Rendition } from 'epubjs';
import { isCurrentWindowFullscreen, setCurrentWindowFullscreen } from '../../../lib/window';
import type { ReadingSettings } from '../../../types/models';

const REFLOW_EVENT_TIMEOUT_MS = 1_200;
const AUTO_SPREAD_MIN_VIEWPORT_PX = 1_000;
const PAGINATED_GAP_PX = 32;
const READER_MIN_SIDE_GUTTER_PX = 24;
const renditionQueues = new WeakMap<Rendition, Promise<void>>();
interface ReaderBodyLayout {
  leftPercent: number;
  rightPercent: number;
}

const readerBodyLayouts = new WeakMap<Rendition, ReaderBodyLayout>();
const readerBodyLayoutHooks = new WeakSet<Rendition>();
const readerBodyLayoutEventHooks = new WeakSet<Rendition>();

interface RenditionContentHookHost {
  hooks: {
    content: {
      register: (callback: (content: Content) => void) => void;
    };
  };
}

interface RenditionLayoutHost {
  settings?: {
    height?: number | string;
    layout?: string | null;
  };
  manager?: {
    layout?: {
      height?: number;
      name?: string;
      delta?: number;
    };
  };
  book?: {
    package?: {
      metadata?: {
        layout?: string;
      };
    };
    displayOptions?: {
      fixedLayout?: string | boolean;
    };
  };
}

export interface PreserveAndReflowOptions {
  restoreTheme: boolean;
  settings?: ReadingSettings | null;
  preserveTextAnchor?: boolean;
  // An explicit opening location must survive interim first-display layouts.
  restoreTarget?: string;
}

export interface TextAnchor {
  cfi: string;
  viewportY: number;
}

const reflowAnchors = new WeakMap<Rendition, {
  anchor: TextAnchor;
  cfi: string | null;
  left: number;
  top: number;
}>();
const reflowAnchorObservers = new WeakSet<Rendition>();

function readerScrollPosition(): { left: number; top: number } {
  const scroller = document.getElementById('epub-reader-viewport')
    ?.querySelector<HTMLElement>('.epub-container');
  return { left: scroller?.scrollLeft ?? 0, top: scroller?.scrollTop ?? 0 };
}

export async function captureReflowAnchor(rendition: Rendition): Promise<TextAnchor | null> {
  // Page alignment can reveal earlier text after a reflow. Re-capturing that
  // line on the next setting change would drift backwards without navigation.
  const retained = reflowAnchors.get(rendition);
  const position = readerScrollPosition();
  if (retained && retained.cfi === await readCurrentCfi(rendition)
    && retained.left === position.left && retained.top === position.top) {
    return retained.anchor;
  }
  return captureFirstVisibleLine(rendition);
}

export async function rememberReflowAnchor(rendition: Rendition, anchor: TextAnchor): Promise<void> {
  await waitForViewportLayout();
  reflowAnchors.set(rendition, { anchor, cfi: await readCurrentCfi(rendition), ...readerScrollPosition() });
  if (reflowAnchorObservers.has(rendition)) return;
  const scroller = document.getElementById('epub-reader-viewport')
    ?.querySelector<HTMLElement>('.epub-container');
  if (!scroller) return;
  // Explicit navigation can target another character on the same page, so its
  // relocated event invalidates even an unchanged page CFI. Reflow clears the
  // cache before its own events and remembers the anchor only after settling.
  rendition.on('relocated', () => reflowAnchors.delete(rendition));
  scroller.addEventListener('scroll', () => {
    const retained = reflowAnchors.get(rendition);
    if (retained && (retained.left !== scroller.scrollLeft || retained.top !== scroller.scrollTop)) {
      reflowAnchors.delete(rendition);
    }
  }, { passive: true });
  reflowAnchorObservers.add(rendition);
}

export async function preserveAndReflow(
  rendition: Rendition,
  action: (savedCfi: string | null) => Promise<void> | void,
  options: PreserveAndReflowOptions,
): Promise<void> {
  const previous = renditionQueues.get(rendition) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(async () => {
    // Opening asset waits and the final authoritative display belong to this
    // same transaction. Later fullscreen/resize work cannot capture its interim page.
    if (options.restoreTarget) await waitForRenderedAssets(rendition);
    const savedCfi = options.restoreTarget ?? await readCurrentCfi(rendition);
    const textAnchor = options.preserveTextAnchor && !options.restoreTarget
      ? await captureReflowAnchor(rendition)
      : null;
    // The captured anchor stays local through this reflow's own movements;
    // rememberReflowAnchor records its final position once layout settles.
    reflowAnchors.delete(rendition);
    clearFirstLineOffset(rendition);
    const actionRelocated = waitForRelocated(rendition);

    await action(savedCfi);
    await actionRelocated;

    if (options.restoreTheme && options.settings) {
      injectReadingTheme(rendition, options.settings);
      await waitForViewportLayout();
    }

    if (options.restoreTarget) await waitForRenderedAssets(rendition);
    const restoreCfi = options.restoreTarget ?? textAnchor?.cfi ?? savedCfi;
    if (restoreCfi) {
      const restored = waitForRelocated(rendition);
      await rendition.display(restoreCfi);
      await restored;
      if (textAnchor) await correctAnchorPageAfterLayout(rendition, restoreCfi);
    }

    if (textAnchor) {
      await waitForViewportLayout();
      restoreFirstVisibleLine(rendition, textAnchor);
      await rememberReflowAnchor(rendition, textAnchor);
    }

  });

  renditionQueues.set(rendition, current);
  try {
    await current;
  } finally {
    if (renditionQueues.get(rendition) === current) {
      renditionQueues.delete(rendition);
    }
  }
}

export function clearFirstLineOffset(rendition: Rendition): void {
  for (const content of rendition.getContents()) {
    const root = content.document.documentElement;
    if (root.dataset.epubstartFirstLineOffset !== 'true') continue;
    root.style.removeProperty('top');
    root.style.removeProperty('position');
    delete root.dataset.epubstartFirstLineOffset;
  }
}

// 分页模式只有 .epub-container 的列窗口里的文字属于当前页；视口两侧的灰边文字
// 属于相邻页，若作为锚点会让重排后跳到相邻页。连续滚动仍以整个视口为可见范围。
function readingWindowRect(viewport: HTMLElement, rendition: Rendition): DOMRect {
  const rect = viewport.getBoundingClientRect();
  const scroller = viewport.querySelector<HTMLElement>('.epub-container');
  if (rendition.settings.flow === 'scrolled' || !scroller) return rect;
  const scrollerRect = scroller.getBoundingClientRect();
  return new DOMRect(scrollerRect.left + scroller.clientLeft, rect.top, scroller.clientWidth, rect.height);
}

export function captureFirstVisibleLine(rendition: Rendition): TextAnchor | null {
  const viewport = document.getElementById('epub-reader-viewport');
  if (!viewport) return null;
  const viewportRect = readingWindowRect(viewport, rendition);
  let first: {
    content: Content;
    rect: DOMRect;
    frameRect: DOMRect;
    node: Text;
  } | null = null;

  for (const content of rendition.getContents()) {
    const frame = content.window.frameElement;
    if (!(frame instanceof HTMLElement)) continue;
    const frameRect = frame.getBoundingClientRect();
    const walker = content.document.createTreeWalker(
      content.document.body,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          return node.textContent?.trim()
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_REJECT;
        },
      },
    );

    let node = walker.nextNode();
    while (node) {
      const range = content.document.createRange();
      range.selectNodeContents(node);
      for (const rect of Array.from(range.getClientRects())) {
        const globalTop = frameRect.top + rect.top;
        const globalBottom = frameRect.top + rect.bottom;
        const globalLeft = frameRect.left + rect.left;
        const globalRight = frameRect.left + rect.right;
        const isVisible = globalTop >= viewportRect.top - 0.5
          && globalBottom > viewportRect.top + 0.5
          && globalTop < viewportRect.bottom - 0.5
          && globalRight > viewportRect.left + 0.5
          && globalLeft < viewportRect.right - 0.5;
        if (!isVisible || rect.width <= 0 || rect.height <= 0) continue;

        if (!first
          || globalTop < first.frameRect.top + first.rect.top - 0.5
          || (
            Math.abs(globalTop - (first.frameRect.top + first.rect.top)) <= 0.5
            && globalLeft < first.frameRect.left + first.rect.left
          )) {
          first = { content, rect, frameRect, node: node as Text };
        }
      }
      node = walker.nextNode();
    }
  }

  if (!first) return null;
  const start = rangeAtLineStart(
    first.content,
    first.node,
    first.rect,
    first.frameRect,
    viewportRect,
  );
  if (!start) return null;
  return {
    cfi: first.content.cfiFromRange(start),
    viewportY: first.frameRect.top + first.rect.top - viewportRect.top,
  };
}

export function installContinuousScrollStabilizer(
  rendition: Rendition,
): () => void {
  const viewport = document.getElementById('epub-reader-viewport');
  const scroller = viewport?.querySelector<HTMLElement>('.epub-container');
  if (!scroller) return () => undefined;

  let anchor: TextAnchor | null = null;
  let correcting = false;
  let correctionFrame: number | null = null;
  let userScrollPending = false;
  let pointerActive = false;

  const rememberAnchor = () => {
    if (!correcting) anchor = captureFirstVisibleLine(rendition);
  };
  const restoreAnchor = () => {
    if (!anchor || correctionFrame !== null) return;
    correctionFrame = window.requestAnimationFrame(() => {
      correctionFrame = window.requestAnimationFrame(() => {
        correctionFrame = null;
        if (!anchor) return;
        const currentY = locateAnchorViewportY(rendition, anchor.cfi);
        if (currentY === null) return;
        const delta = currentY - anchor.viewportY;
        if (Math.abs(delta) < 0.5) return;
        correcting = true;
        scroller.scrollTop += delta;
        window.requestAnimationFrame(() => {
          correcting = false;
        });
      });
    });
  };

  const onWheel = () => {
    userScrollPending = true;
  };
  const onPointerDown = () => {
    pointerActive = true;
  };
  const onPointerUp = () => {
    pointerActive = false;
  };
  const onTouchMove = () => {
    userScrollPending = true;
  };
  const onScroll = () => {
    if (correcting || (!userScrollPending && !pointerActive)) return;
    userScrollPending = false;
    window.requestAnimationFrame(rememberAnchor);
  };
  const onRendered = () => restoreAnchor();
  const onRemoved = () => restoreAnchor();
  scroller.addEventListener('wheel', onWheel, { passive: true });
  scroller.addEventListener('pointerdown', onPointerDown, { passive: true });
  window.addEventListener('pointerup', onPointerUp, { passive: true });
  scroller.addEventListener('touchmove', onTouchMove, { passive: true });
  scroller.addEventListener('scroll', onScroll, { passive: true });
  rendition.on('rendered', onRendered);
  rendition.on('removed', onRemoved);

  return () => {
    scroller.removeEventListener('wheel', onWheel);
    scroller.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointerup', onPointerUp);
    scroller.removeEventListener('touchmove', onTouchMove);
    scroller.removeEventListener('scroll', onScroll);
    rendition.off('rendered', onRendered);
    rendition.off('removed', onRemoved);
    if (correctionFrame !== null) window.cancelAnimationFrame(correctionFrame);
  };
}

export interface ReaderViewportGeometry {
  width: number;
  height: number;
  spread: 'none' | 'both';
  gap: number;
}

export function readerViewportGeometry(
  settings: ReadingSettings | null,
): ReaderViewportGeometry | null {
  const viewport = document.getElementById('epub-reader-viewport');
  if (!viewport) return null;
  const { width, height } = viewport.getBoundingClientRect();
  if (width <= 0 || height <= 0) return null;

  const availableWidth = Math.floor(width);
  const spread = resolveSpread(settings, availableWidth);
  const gap = spread === 'both' ? PAGINATED_GAP_PX : 0;
  const maxColumnWidth = settings?.max_column_width_px ?? availableWidth;
  const layoutWidth = spread === 'both'
    ? Math.min(availableWidth, maxColumnWidth * 2 + gap)
    : Math.min(availableWidth, maxColumnWidth);

  return {
    width: Math.max(1, Math.floor(layoutWidth)),
    height: Math.max(1, Math.floor(height)),
    spread,
    gap,
  };
}

export function resizeToViewport(
  rendition: Rendition,
  settings: ReadingSettings | null,
): void {
  const geometry = readerViewportGeometry(settings);
  if (!geometry) return;
  rendition.spread(settings?.flow === 'scrolled' ? 'none' : geometry.spread);
  rendition.resize(geometry.width, geometry.height);
  centerReaderContainer();
}

export async function settleInitialPagination(
  rendition: Rendition,
  settings: ReadingSettings,
  initialTarget?: string,
): Promise<void> {
  if (settings.flow !== 'paginated') return;
  // Ordinary first-open anchoring also runs the anchor-page correction, which
  // only acts on a scrollLeft mismatch. Explicit saved/search targets skip text
  // anchoring and settle entirely inside the rendition's reflow queue.
  if (!initialTarget) await waitForRenderedAssets(rendition);
  await preserveAndReflow(
    rendition,
    () => resizeToViewport(rendition, settings),
    { restoreTheme: true, settings, preserveTextAnchor: !initialTarget, restoreTarget: initialTarget },
  );
}

export async function toggleWindowFullscreen(
  rendition: Rendition,
  settings: ReadingSettings | null,
): Promise<boolean> {
  const nextFullscreen = !(await isCurrentWindowFullscreen());
  await preserveAndReflow(
    rendition,
    async () => {
      await setCurrentWindowFullscreen(nextFullscreen);
      await waitForViewportLayout();
      resizeToViewport(rendition, settings);
    },
    { restoreTheme: true, settings, preserveTextAnchor: true },
  );
  return nextFullscreen;
}

export async function exitWindowFullscreen(
  rendition: Rendition,
  settings: ReadingSettings | null,
): Promise<boolean> {
  if (!(await isCurrentWindowFullscreen())) return false;
  await preserveAndReflow(
    rendition,
    async () => {
      await setCurrentWindowFullscreen(false);
      await waitForViewportLayout();
      resizeToViewport(rendition, settings);
    },
    { restoreTheme: true, settings, preserveTextAnchor: true },
  );
  return true;
}

export function injectReadingTheme(
  rendition: Rendition,
  settings: ReadingSettings,
): void {
  const palette = READING_PALETTES[settings.theme];
  const fontFamily = {
    publisher: 'inherit',
    serif: '"Songti SC", "Noto Serif CJK SC", SimSun, Georgia, serif',
    sans: 'system-ui, "Microsoft YaHei", sans-serif',
    system: 'system-ui, sans-serif',
  }[settings.font_family];
  // EPUB.js makes the paginated body wider than one page. Resolve the stored
  // percentages against the actual column width instead of the full strip,
  // then add a fixed floor so legacy 0% settings still have a visible gutter.
  const layout: ReaderBodyLayout = {
    leftPercent: settings.margin_left_percent,
    rightPercent: settings.margin_right_percent,
  };
  readerBodyLayouts.set(rendition, layout);
  if (!readerBodyLayoutHooks.has(rendition)) {
    const hookHost = rendition as unknown as RenditionContentHookHost;
    hookHost.hooks.content.register((content: Content) => {
      const currentLayout = readerBodyLayouts.get(rendition);
      if (currentLayout) applyReaderBodyLayoutToContent(rendition, content, currentLayout);
    });
    readerBodyLayoutHooks.add(rendition);
  }
  if (!readerBodyLayoutEventHooks.has(rendition)) {
    const applyCurrentBodyLayout = () => {
      const currentLayout = readerBodyLayouts.get(rendition);
      if (currentLayout) applyReaderBodyLayout(rendition, currentLayout);
    };
    rendition.on('rendered', applyCurrentBodyLayout);
    rendition.on('relocated', applyCurrentBodyLayout);
    rendition.on('resized', applyCurrentBodyLayout);
    readerBodyLayoutEventHooks.add(rendition);
  }

  rendition.themes.register('reader-settings', {
    html: {
      'background-color': `${palette.background} !important`,
      color: `${palette.color} !important`,
      height: '100% !important',
      margin: '0 !important',
      'box-sizing': 'border-box !important',
      '-webkit-text-size-adjust': '100% !important',
    },
    body: {
      'background-color': `${palette.background} !important`,
      color: `${palette.color} !important`,
      'box-sizing': 'border-box !important',
      'font-family': `${fontFamily} !important`,
      'font-size': `${settings.font_size_px}px !important`,
      'line-height': `${settings.line_height_multiplier} !important`,
      'min-height': '100% !important',
      margin: '0 !important',
      'padding-top': `${settings.margin_top_px}px !important`,
      'padding-bottom': `${settings.margin_bottom_px}px !important`,
      '-webkit-text-size-adjust': '100% !important',
      'overflow-wrap': 'break-word !important',
      'word-wrap': 'break-word !important',
      'touch-action': 'pan-y !important',
      // These are a reflowable text baseline, not pagination geometry. Older
      // WebViews ignore unsupported properties; publisher block alignment and
      // preformatted text remain authoritative. Fixed-layout pages opt out.
      ...(!isPrePaginatedRendition(rendition) ? {
        'text-align': 'justify',
        'text-justify': 'inter-character',
        'text-spacing-trim': 'trim-start',
        'text-wrap': 'pretty',
      } : {}),
    },
    p: {
      'margin-bottom': `${settings.paragraph_spacing_multiplier}em !important`,
      'text-indent': `${settings.text_indent_em}em !important`,
    },
    // Reflow image sizing is applied after EPUB.js knows the page geometry.
    // Fixed-layout content is left to its own dimensions.
    '*': { color: `${palette.color} !important` },
  });
  rendition.themes.select('reader-settings');
  applyReaderBodyLayout(rendition, layout);
  centerReaderContainer();
}

function applyReaderBodyLayout(
  rendition: Rendition,
  layout: ReaderBodyLayout,
): void {
  for (const content of rendition.getContents()) {
    applyReaderBodyLayoutToContent(rendition, content, layout);
  }
}

function applyReaderBodyLayoutToContent(
  rendition: Rendition,
  content: Content,
  layout: ReaderBodyLayout,
): void {
  const body = content.document.body;
  if (!body) return;
  if (isPrePaginatedRendition(rendition)) return;
  const columnWidth = readReaderColumnWidth(content, body);
  const leftGutter = `${READER_MIN_SIDE_GUTTER_PX + columnWidth * layout.leftPercent / 100}px`;
  const rightGutter = `${READER_MIN_SIDE_GUTTER_PX + columnWidth * layout.rightPercent / 100}px`;
  // EPUB.js owns body padding: paginated columns reserve half the column gap
  // on each side. Removing it lets CSS widen the columns, so their real pitch
  // no longer matches the manager's page step and each turn drifts further.
  for (const child of Array.from(body.children)) {
    const element = child as HTMLElement;
    element.style.setProperty('box-sizing', 'border-box', 'important');
    element.style.setProperty('padding-left', leftGutter, 'important');
    element.style.setProperty('padding-right', rightGutter, 'important');
  }
  body.style.setProperty('touch-action', 'pan-y', 'important');
  applyReaderImageLayoutToContent(rendition, content, body);
}

function applyReaderImageLayoutToContent(
  rendition: Rendition,
  content: Content,
  body: HTMLElement,
): void {
  if (isPrePaginatedRendition(rendition)) return;

  const computed = content.window.getComputedStyle(body);
  const verticalPadding = parseCssPx(computed.paddingTop) + parseCssPx(computed.paddingBottom);
  const pageHeight = readReaderPageHeight(rendition, body);
  const availableHeight = pageHeight - verticalPadding;
  if (!Number.isFinite(availableHeight) || availableHeight <= 0) return;

  const maxHeight = Math.max(1, availableHeight * 0.95);
  for (const element of Array.from(body.querySelectorAll<HTMLElement>('img, svg'))) {
    element.style.setProperty('display', 'block', 'important');
    element.style.setProperty('height', 'auto', 'important');
    element.style.setProperty('max-width', '100%', 'important');
    element.style.setProperty('max-height', `${maxHeight}px`, 'important');
    element.style.setProperty('object-fit', 'contain', 'important');
    element.style.setProperty('page-break-inside', 'avoid', 'important');
    element.style.setProperty('break-inside', 'avoid', 'important');
    element.style.setProperty('box-sizing', 'border-box', 'important');
  }
}

function parseCssPx(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readReaderPageHeight(rendition: Rendition, body: HTMLElement): number {
  const host = rendition as unknown as RenditionLayoutHost;
  const managerHeight = host.manager?.layout?.height;
  if (typeof managerHeight === 'number' && Number.isFinite(managerHeight) && managerHeight > 0) {
    return managerHeight;
  }

  const configuredHeight = parseCssPx(String(host.settings?.height ?? ''));
  if (configuredHeight > 0) return configuredHeight;
  return body.offsetHeight;
}

function isPrePaginatedRendition(rendition: Rendition): boolean {
  const host = rendition as unknown as RenditionLayoutHost;
  return host.settings?.layout === 'pre-paginated'
    || host.manager?.layout?.name === 'pre-paginated'
    || host.book?.package?.metadata?.layout === 'pre-paginated'
    || host.book?.displayOptions?.fixedLayout === true
    || host.book?.displayOptions?.fixedLayout === 'true';
}

function readReaderColumnWidth(content: Content, body: HTMLElement): number {
  const computedColumnWidth = Number.parseFloat(
    content.window.getComputedStyle(body).getPropertyValue('column-width'),
  );
  if (Number.isFinite(computedColumnWidth) && computedColumnWidth > 0) return computedColumnWidth;
  return Math.max(1, body.clientWidth);
}

function centerReaderContainer(): void {
  const viewport = document.getElementById('epub-reader-viewport');
  const container = viewport?.querySelector<HTMLElement>('.epub-container');
  if (!container) return;
  container.style.removeProperty('max-width');
  container.style.marginLeft = 'auto';
  container.style.marginRight = 'auto';
}

function resolveSpread(
  settings: ReadingSettings | null,
  viewportWidth: number,
): 'none' | 'both' {
  if (settings?.flow === 'scrolled' || settings?.spread === 'none') return 'none';
  if (settings?.spread === 'always') return 'both';
  return viewportWidth >= AUTO_SPREAD_MIN_VIEWPORT_PX ? 'both' : 'none';
}

// Keep iframe paper and React tools on the same palette. Only presentation is
// shared here; EPUB settings and CFI do not become a future PDF/TXT contract.
const READING_PALETTES = {
  light: {
    background: '#fbfaf6', color: '#25241f', paper: '251 250 246',
    surface: '251 250 246', subtle: '235 232 224', ink: '37 36 31',
    muted: '113 110 100', line: '135 129 118', accent: '44 107 100',
    'accent-soft': '227 237 231', danger: '163 63 50',
  },
  sepia: {
    background: '#f6ecd8', color: '#43392d', paper: '246 236 216',
    surface: '241 230 204', subtle: '231 218 190', ink: '67 57 45',
    muted: '116 102 81', line: '136 119 93', accent: '44 107 100',
    'accent-soft': '222 226 202', danger: '155 59 46',
  },
  dark: {
    // 深色使用暖炭灰而不是近纯黑，正文与工具也一起降低明暗反差。
    background: '#262520', color: '#d6d0c3', paper: '38 37 32',
    surface: '44 43 37', subtle: '54 52 45', ink: '214 208 195',
    muted: '163 157 144', line: '132 127 114', accent: '137 183 165',
    'accent-soft': '45 60 50', danger: '221 147 133',
  },
};

export function readingBackground(settings: ReadingSettings | null): string {
  return READING_PALETTES[settings?.theme ?? 'light'].background;
}

export function readingThemeVariables(settings: ReadingSettings | null): Record<string, string> {
  const { background: _background, color: _color, ...materials } = READING_PALETTES[settings?.theme ?? 'light'];
  return Object.fromEntries(Object.entries(materials).map(([key, value]) => [`--${key}`, value]));
}

export async function waitForRenditionReady(rendition: Rendition): Promise<void> {
  // `display()` may emit `relocated` before this helper is called; wait for
  // iframe assets and two layout frames instead of waiting for a missed event.
  await waitForRenderedAssets(rendition);
  await waitForViewportLayout();
}

function readCurrentCfi(rendition: Rendition): Promise<string | null> {
  try {
    return Promise.resolve(rendition.currentLocation())
      .then((location: Location | undefined) => location?.start?.cfi ?? null)
      .catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

function waitForRelocated(rendition: Rendition): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      rendition.off('relocated', onRelocated);
      resolve();
    };
    const onRelocated = () => finish();
    const timeoutId = window.setTimeout(finish, REFLOW_EVENT_TIMEOUT_MS);
    rendition.on('relocated', onRelocated);
  });
}

function waitForViewportLayout(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

// EPUB.js 的 moveTo 会把目标页钳制在 display 时的 scrollWidth 之内。字号等设置变化后内容宽度要过两帧
// 才扩展，首次 display 可能把锚点拉回前一页。布局稳定后若锚点所在页与当前位置不一致，再定位一次。
async function correctAnchorPageAfterLayout(rendition: Rendition, cfi: string): Promise<void> {
  if (rendition.settings.flow === 'scrolled') return;
  await waitForViewportLayout();
  const scroller = document.getElementById('epub-reader-viewport')
    ?.querySelector<HTMLElement>('.epub-container');
  const content = rendition.getContents()[0];
  const delta = (rendition as unknown as RenditionLayoutHost).manager?.layout?.delta;
  if (!scroller || !content || !delta) return;
  const { left } = await content.locationOf(cfi);
  const wanted = Math.min(Math.floor(left / delta) * delta, Math.max(0, scroller.scrollWidth - delta));
  if (Math.abs(scroller.scrollLeft - wanted) < 0.5) return;
  const restored = waitForRelocated(rendition);
  await rendition.display(cfi);
  await restored;
}

async function waitForRenderedAssets(rendition: Rendition): Promise<void> {
  const waits = rendition.getContents().flatMap((content) => {
    const document = content.document;
    const fonts = document.fonts?.ready
      ? Promise.resolve(document.fonts.ready).then(() => undefined)
      : Promise.resolve();
    const images = Array.from(document.images)
      .filter((image) => !image.complete)
      .map((image) => new Promise<void>((resolve) => {
        const finish = () => {
          image.removeEventListener('load', finish);
          image.removeEventListener('error', finish);
          resolve();
        };
        image.addEventListener('load', finish, { once: true });
        image.addEventListener('error', finish, { once: true });
      }));
    return [fonts, ...images];
  });
  if (waits.length === 0) {
    await waitForViewportLayout();
    return;
  }
  await Promise.race([
    Promise.all(waits).then(() => undefined),
    new Promise<void>((resolve) => window.setTimeout(resolve, REFLOW_EVENT_TIMEOUT_MS)),
  ]);
  await waitForViewportLayout();
}

function rangeAtLineStart(
  content: Content,
  textNode: Text,
  lineRect: DOMRect,
  frameRect: DOMRect,
  viewportRect: DOMRect,
): Range | null {
  const documentWithCaret = content.document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const caretRangeFromPoint = documentWithCaret.caretRangeFromPoint?.bind(documentWithCaret);
  const visibleLeft = Math.max(lineRect.left, viewportRect.left - frameRect.left);
  const pointX = visibleLeft + Math.min(1, Math.max(0.1, lineRect.width / 2));
  const pointY = lineRect.top + Math.min(lineRect.height / 2, 2);
  const pointRange = caretRangeFromPoint?.(pointX, pointY);
  const onLine = (rect: DOMRect) => rect.width > 0
    && rect.top < lineRect.bottom - 0.5 && rect.bottom > lineRect.top + 0.5
    && rect.right > visibleLeft + 0.1 && rect.left < lineRect.right - 0.1;
  if (pointRange?.startContainer.nodeType === Node.TEXT_NODE) {
    const node = pointRange.startContainer as Text;
    const offset = pointRange.startOffset;
    if (offset < node.length) {
      // A caret at a wrap has rectangles on both sides of the line/column
      // break. A real character range gives EPUB.js one unambiguous target.
      pointRange.setEnd(node, offset + 1);
      if (Array.from(pointRange.getClientRects()).some(onLine)) return pointRange;
    }
  }

  const text = textNode.data;
  let low = 0;
  let high = text.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const probe = content.document.createRange();
    probe.setStart(textNode, 0);
    probe.setEnd(textNode, mid + 1);
    // Prefix intersection stays monotonic even when page columns restart Y.
    if (Array.from(probe.getClientRects()).some(onLine)) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  const range = content.document.createRange();
  range.setStart(textNode, low);
  range.setEnd(textNode, low + 1);
  return Array.from(range.getClientRects()).some(onLine) ? range : null;
}

export function restoreFirstVisibleLine(
  rendition: Rendition,
  anchor: TextAnchor,
): void {
  if (rendition.settings.flow !== 'scrolled') {
    // display(anchor.cfi) already makes this the first paginated line. Moving
    // the document root would invalidate EPUB.js column coordinates.
    return;
  }
  const viewport = document.getElementById('epub-reader-viewport');
  if (!viewport) return;
  const viewportRect = viewport.getBoundingClientRect();
  const targetY = viewportRect.top + anchor.viewportY;

  for (const content of rendition.getContents()) {
    try {
      const frame = content.window.frameElement;
      if (!(frame instanceof HTMLElement)) continue;
      const range = content.range(anchor.cfi);
      const rect = Array.from(range.getClientRects())
        .find((candidate) => candidate.width > 0 || candidate.height > 0);
      if (!rect) continue;
      const currentY = frame.getBoundingClientRect().top + rect.top;
      const delta = targetY - currentY;
      if (Math.abs(delta) < 0.5) return;

      const scroller = viewport.querySelector<HTMLElement>('.epub-container');
      if (scroller) scroller.scrollTop -= delta;
      return;
    } catch {
      // The CFI belongs to another rendered spine item.
    }
  }
}

function locateAnchorViewportY(rendition: Rendition, cfi: string): number | null {
  const viewport = document.getElementById('epub-reader-viewport');
  if (!viewport) return null;
  const viewportTop = viewport.getBoundingClientRect().top;
  for (const content of rendition.getContents()) {
    try {
      const frame = content.window.frameElement;
      if (!(frame instanceof HTMLElement)) continue;
      const range = content.range(cfi);
      const rect = Array.from(range.getClientRects())
        .find((candidate) => candidate.width > 0 || candidate.height > 0);
      if (rect) return frame.getBoundingClientRect().top + rect.top - viewportTop;
    } catch {
      // The CFI is owned by another rendered spine item.
    }
  }
  return null;
}
