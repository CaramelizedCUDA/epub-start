// Reflowable TXT reader sharing Paper & Ink chrome, settings panel, notes panel,
// annotation menus, and reading activity timer with EpubReader. Streams large
// TXT files in O(chunk) via HTTP Range and persists typed `txt_anchor` locations.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  clearBookReadingSettings,
  createNote,
  getReadingProgress,
  getReadingSettings,
  listNotes,
  saveBookReadingSettings,
  saveGlobalReadingSettings,
  setTxtBookEncoding,
} from '../../lib/tauri';
import type {
  Note,
  ReadingSettings,
  ReadingSettingsResult,
  TxtBookEncodingState,
  TxtEncodingOverride,
} from '../../types/models';
import { readingBackground, readingThemeVariables } from './engine/reflow';
import { isCurrentWindowFullscreen, setCurrentWindowFullscreen } from '../../lib/window';
import { NOTE_COLORS, type SelectionInfo } from './engine/highlights';
import { ignoreReaderShortcut } from './engine/keyboard';
import { ReaderChrome, type ReaderPanel } from './ReaderChrome';
import { ReaderSettingsPanel, type NumericSettingKey } from './ReaderSettingsPanel';
import { NotesPanel } from './NotesPanel';
import { NoteEditorModal, NoteMenu, SelectionMenu } from './AnnotationMenu';
import { useReadingActivity } from './useReadingActivity';
import { queueSettingsWrite } from './settingsPersistence';
import { saveReadingLocationInOrder } from './readingLocationQueue';
import { deleteNoteInOrder, updateNoteInOrder } from './noteMutationQueue';
import {
  buildParagraphHighlightRuns,
  buildTxtAnchor,
  findSegmentForCharOffset,
  parseTxtAnchorPayload,
  parseTxtRangePayload,
  resolveTxtAnchor,
  splitSegmentParagraphs,
  type TxtHighlightRange,
  type TxtSearchHit,
} from './txt/txtEngine';
import { TxtStreamBook, type TxtBookIndex } from './txt/txtStreamLoader';

const SETTINGS_SAVE_DEBOUNCE_MS = 300;
const PROGRESS_SAVE_THROTTLE_MS = 2500;
const COLUMN_GAP_PX = 40;

// Chromium internally quantizes multicol geometry to 1/64 px but never rounds it up to
// integer CSS pixels: the rendered column pitch is exactly (fractional content width + gap) / n.
// clientWidth is integer-rounded, so a step of (clientWidth + gap) misses the true pitch by
// up to ±0.5 px per page — the cumulative pagination drift. Measure fractionally instead.
function measureArticleContentWidth(art: HTMLElement): number {
  const rectWidth = art.getBoundingClientRect().width;
  const cs = window.getComputedStyle(art);
  const px = (v: string) => Number.parseFloat(v) || 0;
  return rectWidth - px(cs.paddingLeft) - px(cs.paddingRight) - px(cs.borderLeftWidth) - px(cs.borderRightWidth);
}

interface TxtReaderProps {
  bookId: string;
  bookTitle: string;
  bookRootUrl: string;
  initialEncoding: TxtBookEncodingState;
  initialCharOffset?: number;
  onClose: () => void;
}

interface PendingTxtSelection {
  selectionInfo: SelectionInfo;
  charStart: number;
  charEnd: number;
  byteStart: number;
  byteEnd: number;
  segmentIndex: number;
  prefixSnippet: string;
  suffixSnippet: string;
}

type TxtEditorDraft =
  | { kind: 'new'; selection: PendingTxtSelection; color: string }
  | { kind: 'edit'; note: Note };

const DEFAULT_SETTINGS: ReadingSettings = {
  theme: 'light',
  font_family: 'serif',
  font_size_px: 16,
  line_height_multiplier: 1.8,
  paragraph_spacing_multiplier: 0.6,
  text_indent_em: 2,
  margin_top_px: 24,
  margin_bottom_px: 24,
  margin_left_percent: 6,
  margin_right_percent: 6,
  max_column_width_px: 720,
  flow: 'paginated',
  spread: 'none',
  updated_at: 0,
};

function fontFamilyStyle(family: ReadingSettings['font_family']): string {
  if (family === 'sans') return 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
  if (family === 'system') return 'system-ui, -apple-system, "Segoe UI", sans-serif';
  return '"Noto Serif SC", "Source Han Serif SC", "Songti SC", Georgia, serif';
}

export function TxtReader({
  bookId,
  bookTitle,
  bookRootUrl,
  initialEncoding,
  initialCharOffset,
  onClose,
}: TxtReaderProps) {
  const [encodingState, setEncodingState] = useState<TxtBookEncodingState>(initialEncoding);
  const [switchingEncoding, setSwitchingEncoding] = useState(false);

  const [bookIndex, setBookIndex] = useState<TxtBookIndex | null>(null);
  const [segmentIndex, setSegmentIndex] = useState(0);
  const [segmentText, setSegmentText] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null);

  const [chromeVisible, setChromeVisible] = useState(false);
  const [activePanel, setActivePanel] = useState<ReaderPanel | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  // CSS column-width accepts <length> only — percentages (and thus min(Npx, 100%)) are invalid
  // and silently fall back to `auto`, which breaks horizontal pagination entirely. Measure the
  // article content width in px and snap columns so each page is an exact integer number of columns.
  const [pageColumnWidthPx, setPageColumnWidthPx] = useState<number | null>(null);

  const [settingsResult, setSettingsResult] = useState<ReadingSettingsResult | null>(null);
  const [settingsScope, setSettingsScope] = useState<'global' | 'book'>('global');
  const [draftSettings, setDraftSettings] = useState<ReadingSettings>(DEFAULT_SETTINGS);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  const [notes, setNotes] = useState<Note[]>([]);
  const [notesError, setNotesError] = useState<string | null>(null);
  const [isSavingNote, setIsSavingNote] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<PendingTxtSelection | null>(null);
  const [clickedNote, setClickedNote] = useState<{ note: Note; point: { x: number; y: number } } | null>(null);
  const [editorDraft, setEditorDraft] = useState<TxtEditorDraft | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [searchHits, setSearchHits] = useState<TxtSearchHit[]>([]);
  const [searchLimited, setSearchLimited] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [activeSearchHighlight, setActiveSearchHighlight] = useState<{ start: number; end: number } | null>(null);

  const streamRef = useRef<TxtStreamBook | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const settingsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const progressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const pendingLocalCharRef = useRef<number | null>(null);
  const pendingJumpToLastPageRef = useRef(false);
  const latestSaveArgsRef = useRef<Parameters<typeof saveReadingLocationInOrder>[0] | null>(null);

  // Reading activity timer (shares exact B4 visibility contract with EpubReader)
  useReadingActivity({ bookId, isReady: !isLoading && !error });

  const effectiveSettings = draftSettings;
  const isPaginated = effectiveSettings.flow === 'paginated';
  const currentSegment = bookIndex?.segments[segmentIndex] ?? null;

  // Measure the article content width and derive a snapped column width: n columns per page,
  // each page exactly (width + gap) so scroll stepping stays aligned with the column grid.
  // Fractional px is intentional — flooring would accumulate misalignment across pages.
  useLayoutEffect(() => {
    if (!isPaginated) {
      setPageColumnWidthPx(null);
      return;
    }
    const compute = () => {
      const art = articleRef.current;
      if (!art) return;
      const width = measureArticleContentWidth(art);
      if (width <= 0) return;
      const maxCol = Math.max(200, effectiveSettings.max_column_width_px);
      const columnsPerPage = Math.max(1, Math.ceil((width + COLUMN_GAP_PX) / (maxCol + COLUMN_GAP_PX)));
      // Shave a few layout quanta so 1/64 px rounding inside the browser can never push
      // (width + gap) / (colWidth + gap) just below columnsPerPage (which would drop a column
      // and break alignment catastrophically). The stretch algorithm makes the shaved value
      // layout-neutral: rendered pitch depends only on the measured width and column count.
      const colWidth = (width + COLUMN_GAP_PX) / columnsPerPage - COLUMN_GAP_PX - 0.05;
      setPageColumnWidthPx((prev) => (prev !== null && Math.abs(prev - colWidth) < 0.5 ? prev : colWidth));
    };
    compute();
    const vp = viewportRef.current;
    const observer = new ResizeObserver(compute);
    if (vp) observer.observe(vp);
    return () => observer.disconnect();
    // isLoading/segmentIndex: the article element only exists after loading completes,
    // so measurement must re-run when it mounts.
  }, [isPaginated, effectiveSettings, isLoading, segmentIndex]);

  const paragraphs = useMemo(() => splitSegmentParagraphs(segmentText), [segmentText]);

  const currentChapterTitle = useMemo(() => {
    if (!bookIndex || bookIndex.toc.length === 0) {
      return bookIndex ? `第 ${segmentIndex + 1} / ${Math.max(1, bookIndex.segments.length)} 段` : '';
    }
    const segStart = currentSegment?.charStart ?? 0;
    let activeTitle = bookIndex.toc[0]?.title ?? '';
    for (const item of bookIndex.toc) {
      if (item.segmentIndex <= segmentIndex && item.charOffset <= segStart + 1000) {
        activeTitle = item.title;
      } else if (item.segmentIndex > segmentIndex) {
        break;
      }
    }
    return activeTitle;
  }, [bookIndex, segmentIndex, currentSegment]);

  const currentChapterIndex = useMemo(() => {
    if (!bookIndex || bookIndex.toc.length === 0) return null;
    let idx: number | null = null;
    for (const item of bookIndex.toc) {
      if (item.segmentIndex <= segmentIndex) idx = item.index;
      else break;
    }
    return idx;
  }, [bookIndex, segmentIndex]);

  const segmentHighlights = useMemo<TxtHighlightRange[]>(() => {
    if (!currentSegment) return [];
    const out: TxtHighlightRange[] = [];
    for (const note of notes) {
      if (note.anchor_kind !== 'txt_range') continue;
      if (note.content_revision && note.content_revision !== encodingState.content_revision) continue;
      const parsed = parseTxtRangePayload(note.anchor_payload);
      if (!parsed) continue;
      if (parsed.char_end <= currentSegment.charStart || parsed.char_start >= currentSegment.charEnd) {
        continue;
      }
      out.push({
        id: note.id,
        start: Math.max(0, parsed.char_start - currentSegment.charStart),
        end: Math.min(segmentText.length, parsed.char_end - currentSegment.charStart),
        color: note.color,
      });
    }
    return out;
  }, [notes, currentSegment, segmentText.length, encodingState.content_revision]);

  // Flush any queued progress save immediately
  const flushProgressSave = useCallback((): Promise<void> => {
    if (progressTimerRef.current) {
      clearTimeout(progressTimerRef.current);
      progressTimerRef.current = null;
    }
    const pending = latestSaveArgsRef.current;
    if (!pending) return Promise.resolve();
    latestSaveArgsRef.current = null;
    return saveReadingLocationInOrder(pending).then(
      () => undefined,
      (err: unknown) => {
        console.error('Failed to save TXT location:', err);
      },
    );
  }, []);

  const scheduleProgressSave = useCallback(
    (localCharOffset: number) => {
      if (!bookIndex || !currentSegment) return;
      const anchor = buildTxtAnchor(
        segmentText,
        currentSegment,
        localCharOffset,
        currentChapterIndex,
        encodingState.effective_encoding,
      );
      const totalChars = Math.max(1, bookIndex.totalChars);
      const progression = Math.min(1, Math.max(0, anchor.char_offset / totalChars));
      latestSaveArgsRef.current = {
        bookId,
        locationKind: 'txt_anchor',
        locationVersion: 1,
        locationPayload: JSON.stringify(anchor),
        contentRevision: encodingState.content_revision,
        progression,
      };
      if (progressTimerRef.current) clearTimeout(progressTimerRef.current);
      progressTimerRef.current = setTimeout(() => {
        void flushProgressSave();
      }, PROGRESS_SAVE_THROTTLE_MS);
    },
    [bookId, bookIndex, currentSegment, segmentText, currentChapterIndex, encodingState, flushProgressSave],
  );

  // Measure visible paragraph offset & page indicator inside viewport
  const syncViewportMetrics = useCallback(() => {
    const vp = viewportRef.current;
    const art = articleRef.current;
    if (!vp || !art) return;

    if (isPaginated) {
      const pageStep = measureArticleContentWidth(art) + COLUMN_GAP_PX;
      if (pageStep <= 0) return;
      const total = Math.max(1, Math.round((vp.scrollWidth + COLUMN_GAP_PX) / pageStep));
      const page = Math.min(total, Math.max(1, Math.round(vp.scrollLeft / pageStep) + 1));
      setTotalPages(total);
      setCurrentPage(page);
    } else {
      const total = Math.max(1, bookIndex?.segments.length ?? 1);
      setTotalPages(total);
      setCurrentPage(segmentIndex + 1);
    }

    const vpRect = vp.getBoundingClientRect();
    const paraNodes = art.querySelectorAll<HTMLElement>('[data-txt-para-start]');
    for (const node of paraNodes) {
      const rect = node.getBoundingClientRect();
      const visible = isPaginated
        ? rect.right > vpRect.left + 8 && rect.left < vpRect.right - 8
        : rect.bottom > vpRect.top + 8;
      if (visible) {
        const start = Number(node.dataset.txtParaStart ?? '0');
        if (Number.isFinite(start)) {
          scheduleProgressSave(start);
        }
        break;
      }
    }
  }, [isPaginated, bookIndex, segmentIndex, scheduleProgressSave]);

  // 滚动事件不做节流会每次触发 O(可见段落) rect 测量；合并到每帧一次，
  // 停止滚动后最后一帧仍执行，进度落库另有 PROGRESS_SAVE_THROTTLE_MS 兜底。
  const scrollSyncRafRef = useRef<number | null>(null);
  const handleViewportScroll = useCallback(() => {
    if (scrollSyncRafRef.current !== null) return;
    scrollSyncRafRef.current = window.requestAnimationFrame(() => {
      scrollSyncRafRef.current = null;
      syncViewportMetrics();
    });
  }, [syncViewportMetrics]);
  useEffect(() => () => {
    if (scrollSyncRafRef.current !== null) window.cancelAnimationFrame(scrollSyncRafRef.current);
  }, []);

  // Load settings and notes on mount
  useEffect(() => {
    let active = true;
    getReadingSettings({ bookId })
      .then((res) => {
        if (!active) return;
        setSettingsResult(res);
        setSettingsScope(res.book_override ? 'book' : 'global');
        setDraftSettings(res.effective);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setSettingsError(err instanceof Error ? err.message : String(err));
      });
    listNotes({ bookId })
      .then((list) => {
        if (active) setNotes(list);
      })
      .catch((err: unknown) => {
        if (active) setNotesError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [bookId]);

  // Build streaming TXT index whenever book or effective encoding changes
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setIsLoading(true);
    setError(null);
    setRestoreNotice(null);

    const stream = new TxtStreamBook(bookRootUrl, encodingState.effective_encoding);
    streamRef.current = stream;

    (async () => {
      try {
        const idx = await stream.buildIndex(controller.signal);
        if (!active) return;
        setBookIndex(idx);

        if (idx.segments.length === 0) {
          setSegmentIndex(0);
          setSegmentText('');
          setIsLoading(false);
          return;
        }

        let targetSeg = 0;
        let targetLocalChar = 0;

        if (typeof initialCharOffset === 'number' && initialCharOffset > 0) {
          targetSeg = findSegmentForCharOffset(idx.segments, initialCharOffset);
          targetLocalChar = Math.max(0, initialCharOffset - idx.segments[targetSeg].charStart);
        } else {
          const saved = await getReadingProgress({ bookId }).catch(() => null);
          if (!active) return;
          if (saved) {
            const parsedAnchor =
              saved.location_kind === 'txt_anchor'
                ? parseTxtAnchorPayload(saved.location_payload)
                : null;
            const resolved = await resolveTxtAnchor(
              parsedAnchor,
              saved.content_revision,
              encodingState.content_revision,
              saved.progression,
              idx.segments,
              (i) => stream.loadSegmentText(i, controller.signal),
            );
            if (!active) return;
            targetSeg = resolved.segmentIndex;
            targetLocalChar = resolved.localCharOffset;
            if (resolved.kind !== 'exact' && 'reason' in resolved) {
              setRestoreNotice(resolved.reason);
            }
          }
        }

        const text = await stream.loadSegmentText(targetSeg, controller.signal);
        if (!active) return;
        pendingLocalCharRef.current = targetLocalChar;
        setSegmentIndex(targetSeg);
        setSegmentText(text);
        setIsLoading(false);
      } catch (err: unknown) {
        if (!active) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : String(err));
        setIsLoading(false);
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [bookId, bookRootUrl, encodingState.effective_encoding, encodingState.content_revision, initialCharOffset]);

  // Flush progress on pagehide / unmount
  useEffect(() => {
    const onHide = () => {
      void flushProgressSave();
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      void flushProgressSave();
      if (settingsDebounceRef.current) clearTimeout(settingsDebounceRef.current);
      searchAbortRef.current?.abort();
    };
  }, [flushProgressSave]);

  const loadSegment = useCallback(
    async (nextIndex: number, opts?: { localChar?: number; toLastPage?: boolean }) => {
      const stream = streamRef.current;
      const idx = bookIndex;
      if (!stream || !idx) return;
      const clamped = Math.max(0, Math.min(nextIndex, idx.segments.length - 1));
      const text = await stream.loadSegmentText(clamped);
      pendingLocalCharRef.current = opts?.localChar ?? (opts?.toLastPage ? null : 0);
      pendingJumpToLastPageRef.current = Boolean(opts?.toLastPage);
      setSegmentIndex(clamped);
      setSegmentText(text);
      // Prefetch adjacent segment in background
      if (clamped + 1 < idx.segments.length) {
        void stream.loadSegmentText(clamped + 1).catch(() => undefined);
      }
    },
    [bookIndex],
  );

  // Align viewport scroll after segment text or typography changes
  useEffect(() => {
    if (isLoading) return;
    const raf = window.requestAnimationFrame(() => {
      const vp = viewportRef.current;
      const art = articleRef.current;
      if (!vp || !art) return;

      if (pendingJumpToLastPageRef.current && isPaginated) {
        pendingJumpToLastPageRef.current = false;
        const pageStep = measureArticleContentWidth(art) + COLUMN_GAP_PX;
        const total = Math.max(1, Math.round((vp.scrollWidth + COLUMN_GAP_PX) / Math.max(1, pageStep)));
        vp.scrollLeft = Math.max(0, (total - 1) * pageStep);
      } else if (pendingLocalCharRef.current !== null) {
        const targetChar = pendingLocalCharRef.current;
        pendingLocalCharRef.current = null;
        const nodes = art.querySelectorAll<HTMLElement>('[data-txt-para-start]');
        let targetNode: HTMLElement | null = null;
        for (const node of nodes) {
          const s = Number(node.dataset.txtParaStart ?? '0');
          const e = Number(node.dataset.txtParaEnd ?? '0');
          if (targetChar >= s && targetChar <= e) {
            targetNode = node;
            break;
          }
          if (s <= targetChar) targetNode = node;
        }
        if (targetNode) {
          if (isPaginated) {
            const pageStep = measureArticleContentWidth(art) + COLUMN_GAP_PX;
            const vpRect = vp.getBoundingClientRect();
            const nodeRect = targetNode.getBoundingClientRect();
            const relLeft = nodeRect.left - vpRect.left + vp.scrollLeft;
            const pageIdx = Math.max(0, Math.floor(relLeft / Math.max(1, pageStep)));
            vp.scrollLeft = pageIdx * pageStep;
          } else {
            targetNode.scrollIntoView({ block: 'start' });
          }
        } else {
          vp.scrollLeft = 0;
          vp.scrollTop = 0;
        }
      }
      syncViewportMetrics();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [segmentText, segmentIndex, isLoading, isPaginated, effectiveSettings, syncViewportMetrics]);

  // Recompute pagination on window resize
  useEffect(() => {
    const onResize = () => syncViewportMetrics();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [syncViewportMetrics]);

  const handleNext = useCallback(() => {
    const vp = viewportRef.current;
    const art = articleRef.current;
    if (!vp || !art || !bookIndex) return;
    if (isPaginated) {
      const pageStep = measureArticleContentWidth(art) + COLUMN_GAP_PX;
      const total = Math.max(1, Math.round((vp.scrollWidth + COLUMN_GAP_PX) / Math.max(1, pageStep)));
      const page = Math.min(total, Math.max(1, Math.round(vp.scrollLeft / Math.max(1, pageStep)) + 1));
      if (page < total) {
        vp.scrollLeft = page * pageStep;
        syncViewportMetrics();
        return;
      }
    }
    if (segmentIndex + 1 < bookIndex.segments.length) {
      void loadSegment(segmentIndex + 1, { localChar: 0 });
    }
  }, [bookIndex, isPaginated, segmentIndex, loadSegment, syncViewportMetrics]);

  const handlePrevious = useCallback(() => {
    const vp = viewportRef.current;
    const art = articleRef.current;
    if (!vp || !art || !bookIndex) return;
    if (isPaginated) {
      const pageStep = measureArticleContentWidth(art) + COLUMN_GAP_PX;
      const page = Math.max(1, Math.round(vp.scrollLeft / Math.max(1, pageStep)) + 1);
      if (page > 1) {
        vp.scrollLeft = (page - 2) * pageStep;
        syncViewportMetrics();
        return;
      }
    }
    if (segmentIndex > 0) {
      void loadSegment(segmentIndex - 1, { toLastPage: isPaginated });
    }
  }, [bookIndex, isPaginated, segmentIndex, loadSegment, syncViewportMetrics]);

  const handleClose = useCallback(() => {
    void flushProgressSave();
    onClose();
  }, [flushProgressSave, onClose]);

  const handleFullscreen = useCallback(async () => {
    setSettingsError(null);
    try {
      const current = await isCurrentWindowFullscreen();
      await setCurrentWindowFullscreen(!current);
      setIsFullscreen(!current);
    } catch (err: unknown) {
      setSettingsError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Keyboard navigation
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (editorDraft) { setEditorDraft(null); return; }
        if (pendingSelection) { setPendingSelection(null); return; }
        if (clickedNote) { setClickedNote(null); return; }
        if (activePanel) { setActivePanel(null); return; }
        if (isFullscreen) {
          void setCurrentWindowFullscreen(false).then(() => setIsFullscreen(false)).catch(() => undefined);
          return;
        }
        return;
      }
      if (event.key === 'F11') {
        event.preventDefault();
        void handleFullscreen();
        return;
      }
      if (activePanel || editorDraft || ignoreReaderShortcut(event)) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown' || (event.key === ' ' && !event.shiftKey)) {
        event.preventDefault();
        handleNext();
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp' || (event.key === ' ' && event.shiftKey)) {
        event.preventDefault();
        handlePrevious();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePanel, editorDraft, pendingSelection, clickedNote, isFullscreen, handleNext, handlePrevious, handleFullscreen]);

  // Settings persistence (exact same global/book semantics as EpubReader)
  const persistSettings = useCallback(
    (next: ReadingSettings, scope: 'global' | 'book') => {
      setIsSavingSettings(true);
      setSettingsError(null);
      const { updated_at: _unused, ...input } = next;
      const write = () =>
        scope === 'book'
          ? saveBookReadingSettings({ settings: { book_id: bookId, ...input } }).then(() =>
              getReadingSettings({ bookId }),
            )
          : saveGlobalReadingSettings(input).then(() => getReadingSettings({ bookId }));

      void queueSettingsWrite(() => write().catch(() => write()))
        .then((res) => {
          if (res) {
            setSettingsResult(res);
          }
        })
        .catch((err: unknown) => {
          setSettingsError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => setIsSavingSettings(false));
    },
    [bookId],
  );

  const handleDraftSettings = useCallback(
    (next: ReadingSettings) => {
      setDraftSettings(next);
      persistSettings(next, settingsScope);
    },
    [persistSettings, settingsScope],
  );

  const handleNumericSetting = useCallback(
    (key: NumericSettingKey, value: number, persist: boolean) => {
      setDraftSettings((prev) => {
        const next = { ...prev, [key]: value };
        if (settingsDebounceRef.current) clearTimeout(settingsDebounceRef.current);
        if (persist) {
          settingsDebounceRef.current = setTimeout(() => {
            persistSettings(next, settingsScope);
          }, SETTINGS_SAVE_DEBOUNCE_MS);
        }
        return next;
      });
    },
    [persistSettings, settingsScope],
  );

  const handleClearBookOverride = useCallback(() => {
    setIsSavingSettings(true);
    setSettingsError(null);
    void queueSettingsWrite(() =>
      clearBookReadingSettings({ bookId }).then(() => getReadingSettings({ bookId })),
    )
      .then((res) => {
        if (res) {
          setSettingsResult(res);
          setSettingsScope('global');
          setDraftSettings(res.effective);
        }
      })
      .catch((err: unknown) => setSettingsError(err instanceof Error ? err.message : String(err)))
      .finally(() => setIsSavingSettings(false));
  }, [bookId]);

  const handleEncodingChange = useCallback(
    async (override: TxtEncodingOverride) => {
      if (switchingEncoding) return;
      setSwitchingEncoding(true);
      setSettingsError(null);
      try {
        await flushProgressSave();
        const updated = await setTxtBookEncoding({ bookId, encodingOverride: override });
        setEncodingState(updated);
      } catch (err: unknown) {
        setSettingsError(err instanceof Error ? err.message : String(err));
      } finally {
        setSwitchingEncoding(false);
      }
    },
    [bookId, switchingEncoding, flushProgressSave],
  );

  // Text selection -> highlight / note menu
  const handleTextMouseUp = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !currentSegment || !articleRef.current) {
      return;
    }
    const range = sel.getRangeAt(0);
    if (!articleRef.current.contains(range.commonAncestorContainer)) return;
    const selectedText = sel.toString().trim();
    if (!selectedText) return;

    const startParaEl = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement
    )?.closest<HTMLElement>('[data-txt-para-start]');
    const endParaEl = (
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? (range.endContainer as HTMLElement)
        : range.endContainer.parentElement
    )?.closest<HTMLElement>('[data-txt-para-start]');
    if (!startParaEl || !endParaEl) return;

    const localStart = computeOffsetInElement(startParaEl, range.startContainer, range.startOffset)
      + Number(startParaEl.dataset.txtParaStart ?? '0');
    const localEnd = computeOffsetInElement(endParaEl, range.endContainer, range.endOffset)
      + Number(endParaEl.dataset.txtParaStart ?? '0');
    const normStart = Math.min(localStart, localEnd);
    const normEnd = Math.max(localStart, localEnd);
    if (normEnd <= normStart) return;

    const segLen = Math.max(1, segmentText.length);
    const byteSpan = Math.max(0, currentSegment.byteEnd - currentSegment.byteStart);
    const rect = range.getBoundingClientRect();

    setClickedNote(null);
    setPendingSelection({
      selectionInfo: {
        cfiStart: '',
        cfiEnd: '',
        cfiRange: '',
        selectedText,
        point: { x: rect.left + rect.width / 2, y: rect.bottom + 8 },
      },
      charStart: currentSegment.charStart + normStart,
      charEnd: currentSegment.charStart + normEnd,
      byteStart: currentSegment.byteStart + Math.floor((byteSpan * normStart) / segLen),
      byteEnd: currentSegment.byteStart + Math.ceil((byteSpan * normEnd) / segLen),
      segmentIndex,
      prefixSnippet: segmentText.slice(Math.max(0, normStart - 24), normStart),
      suffixSnippet: segmentText.slice(normEnd, Math.min(segmentText.length, normEnd + 24)),
    });
  }, [currentSegment, segmentText, segmentIndex]);

  const handleViewportClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).closest('button, a, mark, input, textarea, select')) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      setPendingSelection(null);
      setClickedNote(null);

      const width = event.currentTarget.clientWidth;
      if (width <= 0) return;
      const ratio = (event.clientX - event.currentTarget.getBoundingClientRect().left) / width;
      if (isPaginated && ratio <= 0.25) {
        handlePrevious();
      } else if (isPaginated && ratio >= 0.75) {
        handleNext();
      } else {
        setChromeVisible((v) => !v);
      }
    },
    [isPaginated, handlePrevious, handleNext],
  );

  // Notes CRUD for txt_range
  const createTxtNote = useCallback(
    async (sel: PendingTxtSelection, content: string, color: string) => {
      setNotesError(null);
      setIsSavingNote(true);
      try {
        const created = await createNote({
          note: {
            book_id: bookId,
            anchor_kind: 'txt_range',
            anchor_payload: JSON.stringify({
              char_start: sel.charStart,
              char_end: sel.charEnd,
              byte_start: sel.byteStart,
              byte_end: sel.byteEnd,
              segment_index: sel.segmentIndex,
              prefix_snippet: sel.prefixSnippet,
              suffix_snippet: sel.suffixSnippet,
            }),
            content_revision: encodingState.content_revision,
            cfi_start: null,
            cfi_end: null,
            cfi_range: null,
            selected_text: sel.selectionInfo.selectedText,
            content: content.trim(),
            color,
          },
        });
        setNotes((prev) => [...prev, created]);
        window.getSelection()?.removeAllRanges();
        setPendingSelection(null);
        setEditorDraft(null);
      } catch (err: unknown) {
        setNotesError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsSavingNote(false);
      }
    },
    [bookId, encodingState.content_revision],
  );

  const updateTxtNote = useCallback(async (note: Note, content: string, color: string) => {
    setNotesError(null);
    setIsSavingNote(true);
    try {
      const updated = await updateNoteInOrder({
        note: {
          id: note.id,
          anchor_kind: note.anchor_kind ?? 'txt_range',
          anchor_payload: note.anchor_payload ?? null,
          content_revision: note.content_revision ?? null,
          cfi_start: note.cfi_start,
          cfi_end: note.cfi_end,
          cfi_range: note.cfi_range,
          selected_text: note.selected_text,
          content: content.trim(),
          color,
        },
      });
      setNotes((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setClickedNote((prev) => (prev && prev.note.id === updated.id ? { ...prev, note: updated } : prev));
      setEditorDraft(null);
    } catch (err: unknown) {
      setNotesError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingNote(false);
    }
  }, []);

  const handleDeleteNote = useCallback(async (noteId: string) => {
    setNotesError(null);
    setIsSavingNote(true);
    try {
      await deleteNoteInOrder(noteId);
      setNotes((prev) => prev.filter((item) => item.id !== noteId));
      setClickedNote(null);
      setEditorDraft(null);
    } catch (err: unknown) {
      setNotesError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingNote(false);
    }
  }, []);

  const handleJumpToNote = useCallback(
    (noteId: string) => {
      const note = notes.find((n) => n.id === noteId);
      const parsed = parseTxtRangePayload(note?.anchor_payload);
      if (!parsed || !bookIndex) return;
      const segIdx = findSegmentForCharOffset(bookIndex.segments, parsed.char_start);
      const seg = bookIndex.segments[segIdx];
      setActivePanel(null);
      void loadSegment(segIdx, { localChar: Math.max(0, parsed.char_start - seg.charStart) });
    },
    [notes, bookIndex, loadSegment],
  );

  // In-book streaming search
  const handleRunSearch = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      const stream = streamRef.current;
      const q = searchInput.trim();
      if (!stream || !q) return;
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;
      setIsSearching(true);
      setSearchHits([]);
      setSearchLimited(false);
      try {
        const result = await stream.searchInBook(q, controller.signal);
        if (controller.signal.aborted) return;
        setSearchHits(result.hits);
        setSearchLimited(result.limited);
      } finally {
        if (!controller.signal.aborted) setIsSearching(false);
      }
    },
    [searchInput],
  );

  const handleJumpToSearchHit = useCallback(
    (hit: TxtSearchHit) => {
      if (!bookIndex) return;
      const seg = bookIndex.segments[hit.segmentIndex];
      if (!seg) return;
      const localStart = Math.max(0, hit.charOffset - seg.charStart);
      setActiveSearchHighlight({ start: localStart, end: localStart + hit.matchLength });
      setActivePanel(null);
      void loadSegment(hit.segmentIndex, { localChar: localStart });
    },
    [bookIndex, loadSegment],
  );

  const themeVars = useMemo(() => readingThemeVariables(effectiveSettings), [effectiveSettings]);
  const bg = readingBackground(effectiveSettings);

  const articleStyle = useMemo<CSSProperties>(() => {
    const base: CSSProperties = {
      fontFamily: fontFamilyStyle(effectiveSettings.font_family),
      fontSize: `${effectiveSettings.font_size_px}px`,
      lineHeight: effectiveSettings.line_height_multiplier,
    };
    if (isPaginated) {
      return {
        ...base,
        height: '100%',
        ...(pageColumnWidthPx !== null
          ? { columnWidth: `${pageColumnWidthPx}px`, columnGap: `${COLUMN_GAP_PX}px`, columnFill: 'auto' as const }
          : {}),
      };
    }
    return {
      ...base,
      maxWidth: `${effectiveSettings.max_column_width_px}px`,
      marginLeft: 'auto',
      marginRight: 'auto',
    };
  }, [effectiveSettings, isPaginated, pageColumnWidthPx]);

  return (
    <div
      data-reader-root
      data-reader-format="txt"
      className="relative flex h-screen w-screen flex-col overflow-hidden bg-paper text-ink select-text"
      style={{ ...themeVars, backgroundColor: bg } as CSSProperties}
    >
      <ReaderChrome
        bookTitle={bookTitle}
        chapterTitle={currentChapterTitle}
        currentPage={currentPage}
        totalPages={totalPages}
        activePanel={activePanel}
        visible={chromeVisible}
        isFullscreen={isFullscreen}
        onClose={handleClose}
        onPrevious={handlePrevious}
        onNext={handleNext}
        onPanel={(panel) => setActivePanel((prev) => (prev === panel ? null : panel))}
        onFullscreen={() => void handleFullscreen()}
        onToggleVisible={() => setChromeVisible((v) => !v)}
      />

      {restoreNotice && (
        <div
          role="status"
          className="absolute left-4 right-4 top-[calc(1rem+var(--reader-safe-top,env(safe-area-inset-top,0px)))] z-30 mx-auto flex max-w-xl items-center justify-between gap-3 rounded-xl border border-line bg-surface/95 px-4 py-2.5 text-xs text-muted shadow-md"
        >
          <span>{restoreNotice}</span>
          <button
            type="button"
            onClick={() => setRestoreNotice(null)}
            className="shrink-0 font-medium text-accent hover:underline"
          >
            知道了
          </button>
        </div>
      )}

      {isLoading ? (
        <div className="flex flex-1 items-center justify-center text-sm text-muted">
          正在流式加载纯文本（{encodingState.effective_encoding.toUpperCase()}）…
        </div>
      ) : error ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <p className="font-reading text-lg text-danger">无法读取纯文本书籍</p>
          <p className="max-w-md text-sm text-muted">{error}</p>
          <button
            type="button"
            onClick={handleClose}
            className="rounded-xl border border-line bg-surface px-4 py-2 text-sm text-ink hover:bg-subtle"
          >
            返回书架
          </button>
        </div>
      ) : (
        <div
          ref={viewportRef}
          data-txt-viewport
          onClick={handleViewportClick}
          onMouseUp={handleTextMouseUp}
          onScroll={handleViewportScroll}
          className={`flex-1 ${
            isPaginated ? 'overflow-x-hidden overflow-y-hidden' : 'overflow-y-auto overflow-x-hidden'
          }`}
          style={{
            paddingTop: `calc(${effectiveSettings.margin_top_px}px + var(--reader-safe-top, env(safe-area-inset-top, 0px)))`,
            paddingBottom: `calc(${Math.max(effectiveSettings.margin_bottom_px, 48)}px + var(--reader-safe-bottom, env(safe-area-inset-bottom, 0px)))`,
            paddingLeft: `calc(${effectiveSettings.margin_left_percent}% + var(--reader-safe-left, env(safe-area-inset-left, 0px)))`,
            paddingRight: `calc(${effectiveSettings.margin_right_percent}% + var(--reader-safe-right, env(safe-area-inset-right, 0px)))`,
          }}
        >
          <article ref={articleRef} data-txt-article style={articleStyle}>
            {paragraphs.map((para) => {
              const runs = buildParagraphHighlightRuns(
                para.text,
                para.startChar,
                segmentHighlights,
                activeSearchHighlight,
              );
              return (
                <p
                  key={`${segmentIndex}-${para.index}`}
                  data-txt-para-start={para.startChar}
                  data-txt-para-end={para.endChar}
                  className={para.isHeading ? 'font-semibold tracking-wide' : 'text-justify'}
                  style={{
                    marginBottom: `${effectiveSettings.paragraph_spacing_multiplier}em`,
                    textIndent: para.isHeading ? '0' : `${effectiveSettings.text_indent_em}em`,
                  }}
                >
                  {runs.map((run, runIdx) => {
                    if (run.noteId && run.color) {
                      return (
                        <mark
                          key={runIdx}
                          data-txt-note-id={run.noteId}
                          style={{ backgroundColor: run.color, color: 'inherit' }}
                          className="cursor-pointer rounded-sm px-0.5"
                          onClick={(event) => {
                            event.stopPropagation();
                            const found = notes.find((n) => n.id === run.noteId);
                            if (found) {
                              setPendingSelection(null);
                              setClickedNote({
                                note: found,
                                point: { x: event.clientX, y: event.clientY + 12 },
                              });
                            }
                          }}
                        >
                          {run.text}
                        </mark>
                      );
                    }
                    if (run.isSearchMatch) {
                      return (
                        <mark
                          key={runIdx}
                          className="rounded-sm bg-accent/25 px-0.5 text-ink"
                        >
                          {run.text}
                        </mark>
                      );
                    }
                    return <span key={runIdx}>{run.text}</span>;
                  })}
                </p>
              );
            })}

            {!isPaginated && bookIndex && (
              <div className="mt-8 flex items-center justify-between border-t border-line pt-4 text-sm">
                <button
                  type="button"
                  disabled={segmentIndex === 0}
                  onClick={() => void loadSegment(segmentIndex - 1, { localChar: 0 })}
                  className="rounded-xl border border-line px-4 py-2 text-ink hover:bg-subtle disabled:opacity-40"
                >
                  上一段
                </button>
                <span className="text-xs text-muted">
                  第 {segmentIndex + 1} / {bookIndex.segments.length} 段
                </span>
                <button
                  type="button"
                  disabled={segmentIndex + 1 >= bookIndex.segments.length}
                  onClick={() => void loadSegment(segmentIndex + 1, { localChar: 0 })}
                  className="rounded-xl border border-line px-4 py-2 text-ink hover:bg-subtle disabled:opacity-40"
                >
                  下一段
                </button>
              </div>
            )}
          </article>
        </div>
      )}

      {activePanel && (
        <>
          <button
            type="button"
            aria-label="关闭阅读工具面板"
            className="absolute inset-0 z-[45] bg-black/20"
            onClick={() => setActivePanel(null)}
          />
          <aside
            ref={panelRef}
            tabIndex={-1}
            data-reader-panel
            role="dialog"
            aria-modal="true"
            aria-label={
              activePanel === 'settings'
                ? '阅读设置'
                : activePanel === 'toc'
                  ? '目录'
                  : activePanel === 'notes'
                    ? '批注'
                    : '搜索当前书籍'
            }
            className="absolute bottom-0 left-0 right-0 z-50 flex max-h-[88vh] flex-col overflow-hidden rounded-t-3xl border border-line bg-surface text-ink shadow-2xl sm:bottom-20 sm:left-auto sm:right-6 sm:max-h-[calc(100vh-8rem)] sm:w-[min(28rem,calc(100%-3rem))] sm:rounded-2xl"
          >
            <div aria-hidden="true" className="mx-auto mt-3 h-[5px] w-[55px] shrink-0 rounded-full bg-line sm:hidden" />
            <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-1 pt-2 sm:pt-4">
              <h2 className="font-reading text-[22px] font-medium">
                {activePanel === 'toc' && '目录'}
                {activePanel === 'search' && '搜索当前书籍'}
                {activePanel === 'notes' && '批注'}
                {activePanel === 'settings' && '阅读设置'}
              </h2>
              <button
                type="button"
                className="min-h-11 rounded px-2 py-1 text-base font-semibold text-accent hover:bg-subtle"
                onClick={() => setActivePanel(null)}
              >
                {activePanel === 'settings' ? '完成' : '关闭'}
              </button>
            </div>
            <div className="min-h-0 overflow-y-auto px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))]">
              {activePanel === 'toc' && (
                <div>
                  {!bookIndex || bookIndex.toc.length === 0 ? (
                    <div className="space-y-3">
                      <p className="text-sm text-muted">
                        本文档未检测到章节标题（纯文本无内置目录）。
                      </p>
                      {bookIndex && bookIndex.segments.length > 1 && (
                        <div className="space-y-1">
                          <p className="text-xs text-muted">
                            可按分段快速跳转（共 {bookIndex.segments.length} 段）：
                          </p>
                          <div className="max-h-72 space-y-1 overflow-y-auto">
                            {bookIndex.segments.map((seg) => (
                              <button
                                key={seg.index}
                                type="button"
                                onClick={() => {
                                  setActivePanel(null);
                                  void loadSegment(seg.index, { localChar: 0 });
                                }}
                                className={`block w-full rounded-lg px-3 py-2 text-left text-sm ${
                                  seg.index === segmentIndex
                                    ? 'bg-accent-soft font-medium text-accent'
                                    : 'text-ink hover:bg-subtle'
                                }`}
                              >
                                第 {seg.index + 1} 段（约 {Math.round((seg.charStart / Math.max(1, bookIndex.totalChars)) * 100)}%）
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <ul className="space-y-1">
                      {bookIndex.toc.map((entry) => (
                        <li key={entry.index}>
                          <button
                            type="button"
                            onClick={() => {
                              const seg = bookIndex.segments[entry.segmentIndex];
                              setActivePanel(null);
                              void loadSegment(entry.segmentIndex, {
                                localChar: Math.max(0, entry.charOffset - (seg?.charStart ?? 0)),
                              });
                            }}
                            className={`block w-full truncate rounded-lg px-3 py-2 text-left text-sm ${
                              entry.index === currentChapterIndex
                                ? 'bg-accent-soft font-medium text-accent'
                                : 'text-ink hover:bg-subtle'
                            }`}
                          >
                            {entry.title}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {activePanel === 'search' && (
                <div>
                  <form onSubmit={(e) => void handleRunSearch(e)} className="flex gap-2">
                    <input
                      type="search"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder="搜索本书正文…"
                      aria-label="搜索本书正文"
                      className="min-h-11 min-w-0 flex-1 rounded-xl border border-line bg-paper px-3 text-sm text-ink outline-none focus:border-accent"
                    />
                    <button
                      type="submit"
                      disabled={isSearching || !searchInput.trim()}
                      className="min-h-11 rounded-xl bg-accent px-4 text-sm text-paper hover:opacity-90 disabled:opacity-50"
                    >
                      {isSearching ? '搜索中…' : '查找'}
                    </button>
                  </form>
                  {searchLimited && (
                    <p className="mt-2 text-xs text-muted">最多显示前 100 条命中，请缩小关键词范围。</p>
                  )}
                  <div className="mt-3 max-h-80 space-y-2 overflow-y-auto">
                    {searchHits.map((hit, idx) => (
                      <button
                        key={`${hit.segmentIndex}-${hit.charOffset}-${idx}`}
                        type="button"
                        onClick={() => handleJumpToSearchHit(hit)}
                        className="block w-full rounded-xl border border-line bg-paper p-3 text-left hover:bg-subtle"
                      >
                        <span className="block truncate text-xs text-accent">{hit.chapterTitle}</span>
                        <span className="mt-1 block line-clamp-2 text-sm text-ink">{hit.snippet}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {activePanel === 'notes' && (
                <div>
                  {notesError && <p role="alert" className="mb-3 text-xs text-danger">{notesError}</p>}
                  <NotesPanel
                    notes={notes}
                    currentContentRevision={encodingState.content_revision}
                    onJump={handleJumpToNote}
                    onEdit={(note) => setEditorDraft({ kind: 'edit', note })}
                    onDelete={(noteId) => void handleDeleteNote(noteId)}
                  />
                </div>
              )}

              {activePanel === 'settings' && (
                <ReaderSettingsPanel
                  draft={draftSettings}
                  scope={settingsScope}
                  hasBookOverride={Boolean(settingsResult?.book_override)}
                  saving={isSavingSettings}
                  error={settingsError}
                  txtEncoding={{
                    state: encodingState,
                    switching: switchingEncoding,
                    onChange: (override) => void handleEncodingChange(override),
                  }}
                  onScope={setSettingsScope}
                  onDraft={handleDraftSettings}
                  onNumeric={handleNumericSetting}
                  onClearOverride={handleClearBookOverride}
                />
              )}
            </div>
          </aside>
        </>
      )}

      {pendingSelection && (
        <SelectionMenu
          selection={pendingSelection.selectionInfo}
          onHighlight={(color) => void createTxtNote(pendingSelection, '', color)}
          onAddNote={() => {
            const sel = pendingSelection;
            setPendingSelection(null);
            setEditorDraft({ kind: 'new', selection: sel, color: NOTE_COLORS[0] });
          }}
          onClose={() => setPendingSelection(null)}
        />
      )}

      {clickedNote && (
        <NoteMenu
          note={clickedNote.note}
          point={clickedNote.point}
          onColor={(color) => void updateTxtNote(clickedNote.note, clickedNote.note.content, color)}
          onEdit={() => {
            const target = clickedNote.note;
            setClickedNote(null);
            setEditorDraft({ kind: 'edit', note: target });
          }}
          onDelete={() => void handleDeleteNote(clickedNote.note.id)}
          onClose={() => setClickedNote(null)}
        />
      )}

      {editorDraft && (
        <NoteEditorModal
          title={editorDraft.kind === 'new' ? '添加批注' : '编辑批注'}
          excerpt={
            editorDraft.kind === 'new'
              ? editorDraft.selection.selectionInfo.selectedText
              : editorDraft.note.selected_text
          }
          initialContent={editorDraft.kind === 'new' ? '' : editorDraft.note.content}
          initialColor={editorDraft.kind === 'new' ? editorDraft.color : editorDraft.note.color}
          canDelete={editorDraft.kind === 'edit'}
          saving={isSavingNote}
          error={notesError}
          onSave={(content, color) => {
            if (editorDraft.kind === 'new') {
              void createTxtNote(editorDraft.selection, content, color);
            } else {
              void updateTxtNote(editorDraft.note, content, color);
            }
          }}
          onDelete={() => {
            if (editorDraft.kind === 'edit') void handleDeleteNote(editorDraft.note.id);
          }}
          onCancel={() => setEditorDraft(null)}
        />
      )}
    </div>
  );
}

function computeOffsetInElement(container: HTMLElement, targetNode: Node, targetOffset: number): number {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let total = 0;
  let current = walker.nextNode();
  while (current) {
    if (current === targetNode) {
      return total + targetOffset;
    }
    total += current.textContent?.length ?? 0;
    current = walker.nextNode();
  }
  return total;
}
