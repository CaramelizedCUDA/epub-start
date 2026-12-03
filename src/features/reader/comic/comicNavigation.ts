// 漫画翻页用的纯计算：页地址、左右点击、进度恢复。
// 不碰界面，方便在没有窗口的情况下测试。

export interface ComicPageRef {
  index: number;
  key: string;
  chapter_index: number;
  entry_crc32: number | null;
}

export interface SavedComicPlace {
  pageIndex: number;
  pageKey: string | null;
  entryCrc32: number | null;
  progression: number | null;
  contentRevision: string | null;
}

export type ComicRestoreKind = 'exact' | 'same_page' | 'nearest' | 'start';

export interface ComicRestore {
  kind: ComicRestoreKind;
  index: number;
}

export function comicPageUrl(bookRootUrl: string, pageKey: string): string {
  const base = bookRootUrl.endsWith('/') ? bookRootUrl : `${bookRootUrl}/`;
  const encoded = pageKey.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  return `${base}${encoded}`;
}

/** 从左向右时，点左边是上一页。从右向左（漫画）时，点左边是下一页。 */
export function turnDelta(side: 'left' | 'right', direction: 'ltr' | 'rtl'): -1 | 1 {
  if (direction === 'rtl') return side === 'left' ? 1 : -1;
  return side === 'left' ? -1 : 1;
}

export function stepPage(index: number, count: number, delta: number): number {
  if (count <= 0) return 0;
  return Math.min(count - 1, Math.max(0, index + delta));
}

export function progressionFor(index: number, count: number): number {
  if (count <= 1) return 0;
  return Math.min(1, Math.max(0, index / (count - 1)));
}

export function fixedPagePayload(page: ComicPageRef): string {
  return JSON.stringify({
    page_index: page.index,
    page_key: page.key,
    entry_crc32: page.entry_crc32,
    zoom: null,
    viewport_x: null,
    viewport_y: null,
  });
}

export function parseFixedPage(raw: string | null | undefined): Omit<SavedComicPlace, 'progression' | 'contentRevision'> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      page_index?: unknown;
      page_key?: unknown;
      entry_crc32?: unknown;
    };
    if (typeof parsed.page_index !== 'number' || !Number.isFinite(parsed.page_index)) return null;
    return {
      pageIndex: parsed.page_index,
      pageKey: typeof parsed.page_key === 'string' ? parsed.page_key : null,
      entryCrc32: typeof parsed.entry_crc32 === 'number' ? parsed.entry_crc32 : null,
    };
  } catch {
    return null;
  }
}

/**
 * 文件没变：停在原来的页。
 * 文件变了但同一张图还在：跟过去。
 * 图没了：用大致百分比找附近的页，找不到就从第一页开始。
 */
export function restoreComicPage(
  pages: ComicPageRef[],
  saved: SavedComicPlace | null,
  contentRevision: string,
): ComicRestore {
  if (!saved || pages.length === 0) return { kind: 'start', index: 0 };
  const bounded = saved.pageIndex >= 0 && saved.pageIndex < pages.length ? pages[saved.pageIndex] : undefined;
  if (saved.contentRevision === contentRevision && bounded && bounded.key === saved.pageKey) {
    return { kind: 'exact', index: bounded.index };
  }
  const found = saved.pageKey ? pages.find((page) => page.key === saved.pageKey) : undefined;
  if (
    found
    && (saved.entryCrc32 == null || found.entry_crc32 == null || found.entry_crc32 === saved.entryCrc32)
  ) {
    return { kind: 'same_page', index: found.index };
  }
  if (saved.progression != null && saved.progression >= 0 && saved.progression <= 1) {
    const index = Math.round(saved.progression * Math.max(pages.length - 1, 0));
    return { kind: 'nearest', index };
  }
  return { kind: 'start', index: 0 };
}
