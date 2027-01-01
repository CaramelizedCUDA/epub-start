// 漫画阅读器：一页一张图，不经过 EPUB / TXT 的重排分页。
// 点左右两侧翻页；从右向左时左右对调。也可以改成上下滚动。
import { useCallback, useEffect, useRef, useState } from 'react';
import { getComicOutline, getReadingProgress, setComicReadingPreferences } from '../../lib/tauri';
import { createKeyedSerialQueue } from '../../lib/keyedSerialQueue';
import { saveReadingLocationInOrder } from './readingLocationQueue';
import type { ComicOutline } from '../../types/models';
import { isCurrentWindowFullscreen, setCurrentWindowFullscreen } from '../../lib/window';
import { ignoreReaderShortcut } from './engine/keyboard';
import { ReaderChrome, type ReaderPanel } from './ReaderChrome';
import { useReadingActivity } from './useReadingActivity';
import {
  comicPageUrl,
  fixedPagePayload,
  parseFixedPage,
  progressionFor,
  restoreComicPage,
  stepPage,
  turnDelta,
} from './comic/comicNavigation';

const comicPreferenceQueue = createKeyedSerialQueue();

interface ComicReaderProps {
  bookId: string;
  bookTitle: string;
  bookRootUrl: string;
  onClose: () => void;
}

export function ComicReader({ bookId, bookTitle, bookRootUrl, onClose }: ComicReaderProps) {
  const [outline, setOutline] = useState<ComicOutline | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [panel, setPanel] = useState<ReaderPanel | null>(null);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const saveTimer = useRef<number | null>(null);
  const requestJump = useRef(false);
  const outlineRef = useRef<ComicOutline | null>(null);
  const pageRef = useRef(0);

  useReadingActivity({ bookId, isReady: outline !== null && error === null });

  const direction = outline?.reading_direction === 'rtl' ? 'rtl' : 'ltr';
  const vertical = outline?.page_layout === 'continuous_vertical';
  const pages = outline?.pages ?? [];
  const page = pages[pageIndex];
  const chapter = page && outline ? outline.chapters[page.chapter_index] : undefined;

  const flushProgress = useCallback((nextOutline: ComicOutline | null, index: number) => {
    const current = nextOutline?.pages[index];
    if (!nextOutline || !current) return;
    void saveReadingLocationInOrder({
      bookId,
      locationKind: 'fixed_page',
      locationVersion: 1,
      locationPayload: fixedPagePayload(current),
      contentRevision: nextOutline.content_revision,
      progression: progressionFor(index, nextOutline.pages.length),
    }).catch(() => undefined);
  }, [bookId]);

  const goTo = useCallback((index: number, jump = true) => {
    const count = outlineRef.current?.pages.length ?? 0;
    const next = stepPage(index, count, 0);
    pageRef.current = next;
    if (jump) requestJump.current = true;
    setPageIndex(next);
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => flushProgress(outlineRef.current, next), 400);
  }, [flushProgress]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const loaded = await getComicOutline({ bookId });
        if (cancelled) return;
        const saved = await getReadingProgress({ bookId }).catch(() => null);
        const place = parseFixedPage(saved?.location_payload);
        const restored = restoreComicPage(
          loaded.pages,
          place
            ? {
                ...place,
                progression: saved?.progression ?? null,
                contentRevision: saved?.content_revision ?? null,
              }
            : null,
          loaded.content_revision,
        );
        outlineRef.current = loaded;
        pageRef.current = restored.index;
        requestJump.current = true;
        setOutline(loaded);
        setPageIndex(restored.index);
        if (restored.kind === 'nearest' || restored.kind === 'same_page') {
          setNotice('页面有变化，已尽量回到上次的位置。');
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  useEffect(() => {
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
      flushProgress(outlineRef.current, pageRef.current);
    };
  }, [flushProgress]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (ignoreReaderShortcut(event) || panel) return;
      const forward = direction === 'rtl' ? event.key === 'ArrowLeft' : event.key === 'ArrowRight';
      const back = direction === 'rtl' ? event.key === 'ArrowRight' : event.key === 'ArrowLeft';
      if (event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === ' ' || forward) {
        event.preventDefault();
        goTo(pageRef.current + 1);
      } else if (event.key === 'ArrowUp' || event.key === 'PageUp' || back) {
        event.preventDefault();
        goTo(pageRef.current - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [direction, goTo, panel]);

  useEffect(() => {
    if (!vertical || !requestJump.current || !scrollRef.current) return;
    requestJump.current = false;
    const node = scrollRef.current.querySelector(`[data-comic-page="${pageIndex}"]`);
    node?.scrollIntoView({ block: 'start' });
  }, [pageIndex, vertical, outline]);

  const turn = (side: 'left' | 'right') => {
    goTo(pageRef.current + turnDelta(side, direction));
  };

  const updatePrefs = (change: {
    readingDirection?: 'ltr' | 'rtl' | 'inherit';
    pageLayout?: 'single' | 'continuous_vertical';
  }) => {
    void comicPreferenceQueue(bookId, async () => {
      const current = outlineRef.current;
      if (!current) return;
      const currentDirection = current.direction_override === 'rtl' || current.direction_override === 'ltr'
        ? current.direction_override
        : 'inherit';
      const currentLayout = current.page_layout === 'continuous_vertical'
        ? 'continuous_vertical'
        : 'single';
      const next = await setComicReadingPreferences({
        bookId,
        readingDirection: change.readingDirection ?? currentDirection,
        pageLayout: change.pageLayout ?? currentLayout,
      });
      outlineRef.current = next;
      if (next.page_layout === 'continuous_vertical') {
        requestJump.current = true;
      }
      setOutline(next);
    }).catch(() => undefined);
  };

  const chapterTitle = chapter
    ? [chapter.number_label, chapter.title].filter(Boolean).join(' ')
    : bookTitle;

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-black text-white">
      <ReaderChrome
        bookTitle={bookTitle}
        chapterTitle={chapterTitle}
        currentPage={pages.length === 0 ? 0 : pageIndex + 1}
        totalPages={pages.length}
        activePanel={panel}
        visible={chromeVisible}
        isFullscreen={fullscreen}
        onClose={onClose}
        onPrevious={() => goTo(pageRef.current - 1)}
        onNext={() => goTo(pageRef.current + 1)}
        onPanel={(next) => setPanel((current) => (current === next ? null : next))}
        onFullscreen={async () => {
          const next = !(await isCurrentWindowFullscreen());
          await setCurrentWindowFullscreen(next);
          setFullscreen(next);
        }}
        onToggleVisible={() => setChromeVisible((visible) => !visible)}
      />

      {loading && <p className="grid h-full place-items-center text-sm text-white/70">正在打开漫画…</p>}
      {error && (
        <div className="grid h-full place-items-center px-6 text-center">
          <p className="max-w-md text-sm leading-relaxed">{error}</p>
        </div>
      )}

      {!loading && !error && vertical && (
        <div
          ref={scrollRef}
          className="h-full overflow-y-auto"
          onScroll={(event) => {
            const container = event.currentTarget;
            const nodes = [...container.querySelectorAll<HTMLElement>('[data-comic-page]')];
            const top = container.scrollTop + 8;
            let current = 0;
            for (const node of nodes) {
              if (node.offsetTop <= top) current = Number(node.dataset.comicPage ?? 0);
            }
            if (current !== pageRef.current) goTo(current, false);
          }}
        >
          {pages.map((item) => (
            <img
              key={item.key}
              data-comic-page={item.index}
              src={comicPageUrl(bookRootUrl, item.key)}
              alt=""
              loading="lazy"
              className="mx-auto block w-full max-w-3xl"
            />
          ))}
        </div>
      )}

      {!loading && !error && !vertical && page && (
        <div className="flex h-full">
          <button type="button" aria-label={direction === 'rtl' ? '下一页' : '上一页'} className="h-full w-[22%]" onClick={() => turn('left')} />
          <button type="button" className="grid h-full min-w-0 flex-1 place-items-center" onClick={() => setChromeVisible((visible) => !visible)}>
            <img
              key={page.key}
              src={comicPageUrl(bookRootUrl, page.key)}
              alt=""
              className="max-h-full max-w-full object-contain"
            />
          </button>
          <button type="button" aria-label={direction === 'rtl' ? '上一页' : '下一页'} className="h-full w-[22%]" onClick={() => turn('right')} />
        </div>
      )}

      {notice && (
        <p className="pointer-events-none absolute bottom-28 left-0 right-0 text-center text-xs text-white/80">{notice}</p>
      )}

      {panel && outline && (
        <ComicSidePanel
          panel={panel}
          outline={outline}
          pageIndex={pageIndex}
          onClose={() => setPanel(null)}
          onJump={(index) => {
            goTo(index);
            setPanel(null);
          }}
          onDirection={(value) => updatePrefs({ readingDirection: value })}
          onLayout={(value) => updatePrefs({ pageLayout: value })}
        />
      )}
    </div>
  );
}

function ComicSidePanel({
  panel,
  outline,
  pageIndex,
  onClose,
  onJump,
  onDirection,
  onLayout,
}: {
  panel: ReaderPanel;
  outline: ComicOutline;
  pageIndex: number;
  onClose: () => void;
  onJump: (index: number) => void;
  onDirection: (value: 'ltr' | 'rtl' | 'inherit') => void;
  onLayout: (value: 'single' | 'continuous_vertical') => void;
}) {
  return (
    <aside className="absolute bottom-28 left-4 right-4 top-24 z-30 overflow-y-auto rounded-2xl border border-line bg-paper p-4 text-ink shadow-lg md:left-auto md:w-80">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-reading text-lg">
          {panel === 'toc' ? '章节' : panel === 'settings' ? '阅读' : panel === 'search' ? '搜索' : '批注'}
        </h2>
        <button type="button" onClick={onClose} className="text-sm text-muted">关闭</button>
      </div>
      {panel === 'toc' && (
        <ul className="space-y-1">
          {outline.chapters.map((chapter, index) => (
            <li key={`${chapter.title}-${chapter.page_start}`}>
              <button
                type="button"
                onClick={() => onJump(chapter.page_start)}
                className={`w-full rounded-lg px-2 py-2 text-left text-sm hover:bg-subtle ${pageIndex >= chapter.page_start && pageIndex < chapter.page_start + chapter.page_count ? 'bg-subtle' : ''}`}
              >
                {[chapter.number_label, chapter.title].filter(Boolean).join(' ') || `第 ${index + 1} 话`}
                <span className="ml-2 text-xs text-muted">{chapter.page_count} 页</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {panel === 'settings' && (
        <div className="space-y-4 text-sm">
          <label className="block">
            阅读方向
            <select
              className="mt-1 w-full border border-line bg-paper px-2 py-2"
              value={outline.direction_override ?? 'inherit'}
              onChange={(event) => onDirection(event.target.value as 'ltr' | 'rtl' | 'inherit')}
            >
              <option value="inherit">跟随漫画信息{outline.metadata_direction === 'rtl' ? '（从右向左）' : outline.metadata_direction === 'ltr' ? '（从左向右）' : ''}</option>
              <option value="ltr">从左向右</option>
              <option value="rtl">从右向左</option>
            </select>
          </label>
          <label className="block">
            翻页方式
            <select
              className="mt-1 w-full border border-line bg-paper px-2 py-2"
              value={outline.page_layout}
              onChange={(event) => onLayout(event.target.value as 'single' | 'continuous_vertical')}
            >
              <option value="single">单页点击</option>
              <option value="continuous_vertical">上下滚动</option>
            </select>
          </label>
        </div>
      )}
      {panel === 'search' && <p className="text-sm leading-relaxed text-muted">漫画是图片，没有可以搜索的正文。</p>}
      {panel === 'notes' && <p className="text-sm leading-relaxed text-muted">这一版漫画先不记录文字批注，阅读进度会自动保存。</p>}
    </aside>
  );
}
