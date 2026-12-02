// Streaming HTTP Range loader for TXT books via the controlled Rust protocol
// endpoint (`{bookRootUrl}source`). Never loads a full multi-megabyte TXT file
// into RAM at once: indexes ~24 KiB newline-aligned byte segments in O(chunk)
// memory and caches only a bounded LRU window of decoded segments.
import type { TxtEffectiveEncoding } from '../../../types/models';
import {
  bomLengthForEncoding,
  detectChapterHeading,
  findLastNewlineByteBoundary,
  type TxtSearchHit,
  type TxtSegmentMeta,
  type TxtTocEntry,
} from './txtEngine';

const INDEX_RANGE_BYTES = 128 * 1024;
const TARGET_SEGMENT_BYTES = 24 * 1024;
const SEGMENT_CACHE_CAPACITY = 8;
const MAX_SEARCH_HITS = 100;

export interface TxtBookIndex {
  totalBytes: number;
  totalChars: number;
  encoding: TxtEffectiveEncoding;
  segments: TxtSegmentMeta[];
  toc: TxtTocEntry[];
}

export class TxtStreamBook {
  private readonly sourceUrl: string;
  private readonly encoding: TxtEffectiveEncoding;
  private readonly cache = new Map<number, string>();
  public index: TxtBookIndex = {
    totalBytes: 0,
    totalChars: 0,
    encoding: 'utf-8',
    segments: [],
    toc: [],
  };

  constructor(bookRootUrl: string, encoding: TxtEffectiveEncoding) {
    this.sourceUrl = `${bookRootUrl.replace(/\/?$/, '/')}source`;
    this.encoding = encoding;
  }

  async fetchRange(start: number, endInclusive: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; totalBytes: number }> {
    // Byte range travels as a query parameter, not a Range header: Android WebView
    // re-applies the request Range header to intercepted protocol responses (double
    // slicing), while the query form reaches the Rust handler untouched everywhere.
    const response = await fetch(`${this.sourceUrl}?range=${start}-${endInclusive}`, {
      method: 'GET',
      signal,
    });
    if (!response.ok && response.status !== 206) {
      const detail = await response.text().catch(() => '');
      throw new Error(detail || `BOOK_SOURCE_UNAVAILABLE: HTTP ${response.status}`);
    }
    const buf = new Uint8Array(await response.arrayBuffer());
    const contentRange = response.headers.get('Content-Range');
    let totalBytes = buf.byteLength;
    if (contentRange) {
      const slash = contentRange.lastIndexOf('/');
      if (slash >= 0) {
        const parsed = Number(contentRange.slice(slash + 1));
        if (Number.isFinite(parsed) && parsed >= 0) totalBytes = parsed;
      }
    } else {
      const cl = Number(response.headers.get('Content-Length') ?? '');
      if (Number.isFinite(cl) && cl > 0) totalBytes = cl;
    }
    return { bytes: buf, totalBytes };
  }

  /**
   * Streams the file in 128 KiB Range chunks, slicing into ~24 KiB exact
   * newline-aligned byte segments and collecting heuristic chapter headings
   * without retaining decoded text in memory.
   */
  async buildIndex(signal?: AbortSignal): Promise<TxtBookIndex> {
    this.cache.clear();
    const decoder = new TextDecoder(this.encoding, { fatal: false });
    const segments: TxtSegmentMeta[] = [];
    const toc: TxtTocEntry[] = [];

    const first = await this.fetchRange(0, INDEX_RANGE_BYTES - 1, signal);
    const totalBytes = first.totalBytes;
    if (totalBytes === 0) {
      this.index = { totalBytes: 0, totalChars: 0, encoding: this.encoding, segments: [], toc: [] };
      return this.index;
    }

    const bomLen = bomLengthForEncoding(first.bytes, this.encoding);
    let fileCursor = bomLen;
    let charCursor = 0;
    let currentChunk: Uint8Array = first.bytes.subarray(bomLen);
    let currentChunkFileStart = bomLen;

    let pendingBytes: Uint8Array = new Uint8Array(0);
    let pendingStart = bomLen;

    const emitSegment = (rawSlice: Uint8Array, byteStart: number, byteEnd: number) => {
      if (rawSlice.byteLength === 0) return;
      const decoded = decoder.decode(rawSlice).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const segIndex = segments.length;
      let segTitle: string | null = null;

      let lineOffset = 0;
      const lines = decoded.split('\n');
      for (const line of lines) {
        const heading = detectChapterHeading(line);
        if (heading) {
          if (segTitle === null) segTitle = heading;
          const approxByte =
            byteStart +
            Math.floor(((byteEnd - byteStart) * lineOffset) / Math.max(1, decoded.length));
          toc.push({
            index: toc.length,
            title: heading,
            segmentIndex: segIndex,
            charOffset: charCursor + lineOffset,
            byteOffset: approxByte,
          });
        }
        lineOffset += line.length + 1;
      }

      const charStart = charCursor;
      const charEnd = charCursor + decoded.length;
      charCursor = charEnd;

      segments.push({
        index: segIndex,
        byteStart,
        byteEnd,
        charStart,
        charEnd,
        chapterTitle: segTitle,
      });

      // Keep the very first few segments warm in cache for immediate initial render.
      if (segIndex < 2) {
        this.putCache(segIndex, decoded);
      }
    };

    const appendBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
      if (a.byteLength === 0) return b;
      if (b.byteLength === 0) return a;
      const merged = new Uint8Array(a.byteLength + b.byteLength);
      merged.set(a, 0);
      merged.set(b, a.byteLength);
      return merged;
    };

    const drainSegments = (forceFlush: boolean) => {
      while (pendingBytes.byteLength >= TARGET_SEGMENT_BYTES) {
        const window = pendingBytes.subarray(0, TARGET_SEGMENT_BYTES);
        let cut = findLastNewlineByteBoundary(window, this.encoding);
        if (cut <= 0) {
          // Single line longer than TARGET_SEGMENT_BYTES: search forward inside pendingBytes.
          const forwardCut = findLastNewlineByteBoundary(pendingBytes, this.encoding);
          if (forwardCut > 0) {
            cut = forwardCut;
          } else if (forceFlush) {
            cut = pendingBytes.byteLength;
          } else if (pendingBytes.byteLength >= TARGET_SEGMENT_BYTES * 2) {
            // Hard fallback on even byte boundary for huge single-line files without newlines.
            cut =
              this.encoding === 'utf-16le' || this.encoding === 'utf-16be'
                ? TARGET_SEGMENT_BYTES - (TARGET_SEGMENT_BYTES % 2)
                : TARGET_SEGMENT_BYTES;
          } else {
            return;
          }
        }
        const slice = pendingBytes.subarray(0, cut);
        emitSegment(slice, pendingStart, pendingStart + cut);
        pendingStart += cut;
        pendingBytes = pendingBytes.subarray(cut);
      }
      if (forceFlush && pendingBytes.byteLength > 0) {
        emitSegment(pendingBytes, pendingStart, pendingStart + pendingBytes.byteLength);
        pendingStart += pendingBytes.byteLength;
        pendingBytes = new Uint8Array(0);
      }
    };

    // Process first chunk already fetched
    if (currentChunk.byteLength > 0) {
      pendingBytes = appendBytes(pendingBytes, currentChunk);
      fileCursor = currentChunkFileStart + currentChunk.byteLength;
      drainSegments(fileCursor >= totalBytes);
    }

    // Stream remaining chunks via true Range requests
    while (fileCursor < totalBytes) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const rangeEnd = Math.min(totalBytes - 1, fileCursor + INDEX_RANGE_BYTES - 1);
      const next = await this.fetchRange(fileCursor, rangeEnd, signal);
      if (next.bytes.byteLength === 0) break;
      pendingBytes = appendBytes(pendingBytes, next.bytes);
      fileCursor += next.bytes.byteLength;
      drainSegments(fileCursor >= totalBytes);
    }

    drainSegments(true);

    this.index = {
      totalBytes,
      totalChars: charCursor,
      encoding: this.encoding,
      segments,
      toc,
    };
    return this.index;
  }

  async loadSegmentText(segmentIndex: number, signal?: AbortSignal): Promise<string> {
    const cached = this.cache.get(segmentIndex);
    if (cached !== undefined) {
      // Refresh LRU order
      this.cache.delete(segmentIndex);
      this.cache.set(segmentIndex, cached);
      return cached;
    }

    const seg = this.index.segments[segmentIndex];
    if (!seg || seg.byteEnd <= seg.byteStart) return '';

    const { bytes } = await this.fetchRange(seg.byteStart, seg.byteEnd - 1, signal);
    const decoded = new TextDecoder(this.encoding, { fatal: false })
      .decode(bytes)
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
    this.putCache(segmentIndex, decoded);
    return decoded;
  }

  async searchInBook(query: string, signal?: AbortSignal): Promise<{ hits: TxtSearchHit[]; limited: boolean }> {
    const needle = query.trim().toLowerCase();
    if (!needle) return { hits: [], limited: false };

    const hits: TxtSearchHit[] = [];
    let limited = false;
    let lastChapterTitle = '';

    for (const seg of this.index.segments) {
      if (signal?.aborted) return { hits, limited };
      if (seg.chapterTitle) lastChapterTitle = seg.chapterTitle;

      const text = await this.loadSegmentText(seg.index, signal);
      if (signal?.aborted) return { hits, limited };

      const lower = text.toLowerCase();
      let pos = 0;
      while (pos < lower.length) {
        const found = lower.indexOf(needle, pos);
        if (found < 0) break;
        const snippetStart = Math.max(0, found - 24);
        const snippetEnd = Math.min(text.length, found + needle.length + 36);
        const snippet = text.slice(snippetStart, snippetEnd).replace(/\s+/g, ' ').trim();
        hits.push({
          segmentIndex: seg.index,
          charOffset: seg.charStart + found,
          matchLength: needle.length,
          chapterTitle: lastChapterTitle || `第 ${seg.index + 1} 段`,
          snippet,
        });
        if (hits.length >= MAX_SEARCH_HITS) {
          limited = true;
          return { hits, limited };
        }
        pos = found + Math.max(1, needle.length);
      }
    }

    return { hits, limited };
  }

  private putCache(segmentIndex: number, text: string): void {
    if (this.cache.has(segmentIndex)) {
      this.cache.delete(segmentIndex);
    } else if (this.cache.size >= SEGMENT_CACHE_CAPACITY) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(segmentIndex, text);
  }
}
