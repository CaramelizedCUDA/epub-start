// Pure TXT reading engine helpers: chapter heading heuristics, strict UTF-8
// flush validation, stable txt_anchor serialization/resolution, paragraph
// segmentation, and pure-text highlight run slicing.
import type { TxtEffectiveEncoding } from '../../../types/models';

export interface TxtSegmentMeta {
  index: number;
  byteStart: number;
  byteEnd: number;
  charStart: number;
  charEnd: number;
  chapterTitle: string | null;
}

export interface TxtTocEntry {
  index: number;
  title: string;
  segmentIndex: number;
  charOffset: number;
  byteOffset: number;
}

export interface TxtAnchorPayload {
  byte_offset: number;
  char_offset: number;
  chapter_index: number | null;
  encoding: TxtEffectiveEncoding;
  prefix_snippet: string;
  suffix_snippet: string;
  snippet_hash: string;
}

export interface TxtRangePayload {
  char_start: number;
  char_end: number;
  byte_start: number;
  byte_end: number;
  segment_index: number;
  prefix_snippet?: string;
  suffix_snippet?: string;
}

export interface TxtSearchHit {
  segmentIndex: number;
  charOffset: number;
  matchLength: number;
  chapterTitle: string;
  snippet: string;
}

export interface TxtParagraph {
  index: number;
  text: string;
  startChar: number;
  endChar: number;
  isHeading: boolean;
}

export interface TxtTextRun {
  text: string;
  noteId?: string;
  color?: string;
  isSearchMatch?: boolean;
}

export interface TxtHighlightRange {
  id: string;
  start: number;
  end: number;
  color: string;
}

export type TxtAnchorResolution =
  | { kind: 'exact'; segmentIndex: number; localCharOffset: number }
  | { kind: 'degraded_progression'; segmentIndex: number; localCharOffset: number; reason: string }
  | { kind: 'reset'; segmentIndex: number; localCharOffset: number; reason: string };

const MAX_HEADING_CHARS = 60;
const SNIPPET_WINDOW = 28;

const CHAPTER_PATTERNS: RegExp[] = [
  /^第[零一二三四五六七八九十百千万两〇0-9０-９]+[章节卷回部篇集话幕节話巻](?:[\s：:·—\-　].*)?$/,
  /^(?:序章|序幕|楔子|引子|终章|終章|尾声|尾聲|番外|外传|外傳|后记|後記|幕间|幕間|间章|間章|前言|跋)(?:[\s：:·—\-　].*)?$/,
  /^(?:Chapter|CHAPTER|Prologue|PROLOGUE|Epilogue|EPILOGUE|Volume|VOLUME|Part|PART)\b(?:\s+.*)?$/,
  /^(?:プロローグ|エピローグ|あとがき|幕間)(?:[\s：:・　].*)?$/,
];

export function detectChapterHeading(rawLine: string): string | null {
  const line = rawLine.trim();
  if (!line || line.length > MAX_HEADING_CHARS) return null;
  if (CHAPTER_PATTERNS.some((pattern) => pattern.test(line))) {
    return line;
  }
  return null;
}

/**
 * Validates UTF-8 strictly across arbitrary byte chunks including the mandatory
 * final non-streaming decode() flush (ADR-0002 §4).
 */
export function isStrictUtf8WithFlush(chunks: Uint8Array[]): boolean {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (const chunk of chunks) {
      decoder.decode(chunk, { stream: true });
    }
    // Final flush catches truncated multi-byte sequences at EOF (e.g. trailing 0xC3).
    decoder.decode();
    return true;
  } catch {
    return false;
  }
}

export function computeSnippetHash(prefix: string, suffix: string): string {
  const input = `${prefix}|${suffix}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function buildTxtAnchor(
  segmentText: string,
  segment: TxtSegmentMeta,
  localCharOffset: number,
  chapterIndex: number | null,
  encoding: TxtEffectiveEncoding,
): TxtAnchorPayload {
  const clamped = Math.max(0, Math.min(localCharOffset, segmentText.length));
  const prefix = segmentText.slice(Math.max(0, clamped - SNIPPET_WINDOW), clamped);
  const suffix = segmentText.slice(clamped, Math.min(segmentText.length, clamped + SNIPPET_WINDOW));
  const ratio = segmentText.length > 0 ? clamped / segmentText.length : 0;
  const byteSpan = Math.max(0, segment.byteEnd - segment.byteStart);
  const byteOffset = segment.byteStart + Math.floor(byteSpan * ratio);
  return {
    byte_offset: byteOffset,
    char_offset: segment.charStart + clamped,
    chapter_index: chapterIndex,
    encoding,
    prefix_snippet: prefix,
    suffix_snippet: suffix,
    snippet_hash: computeSnippetHash(prefix, suffix),
  };
}

export function parseTxtAnchorPayload(raw: string | null | undefined): TxtAnchorPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TxtAnchorPayload>;
    if (
      typeof parsed.byte_offset !== 'number' ||
      typeof parsed.char_offset !== 'number' ||
      typeof parsed.encoding !== 'string' ||
      typeof parsed.prefix_snippet !== 'string' ||
      typeof parsed.suffix_snippet !== 'string' ||
      typeof parsed.snippet_hash !== 'string'
    ) {
      return null;
    }
    return {
      byte_offset: parsed.byte_offset,
      char_offset: parsed.char_offset,
      chapter_index: typeof parsed.chapter_index === 'number' ? parsed.chapter_index : null,
      encoding: parsed.encoding as TxtEffectiveEncoding,
      prefix_snippet: parsed.prefix_snippet,
      suffix_snippet: parsed.suffix_snippet,
      snippet_hash: parsed.snippet_hash,
    };
  } catch {
    return null;
  }
}

export function parseTxtRangePayload(raw: string | null | undefined): TxtRangePayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TxtRangePayload>;
    if (
      typeof parsed.char_start !== 'number' ||
      typeof parsed.char_end !== 'number' ||
      typeof parsed.byte_start !== 'number' ||
      typeof parsed.byte_end !== 'number' ||
      typeof parsed.segment_index !== 'number' ||
      parsed.char_end <= parsed.char_start
    ) {
      return null;
    }
    return {
      char_start: parsed.char_start,
      char_end: parsed.char_end,
      byte_start: parsed.byte_start,
      byte_end: parsed.byte_end,
      segment_index: parsed.segment_index,
      prefix_snippet: typeof parsed.prefix_snippet === 'string' ? parsed.prefix_snippet : undefined,
      suffix_snippet: typeof parsed.suffix_snippet === 'string' ? parsed.suffix_snippet : undefined,
    };
  } catch {
    return null;
  }
}

export function findSegmentForCharOffset(
  segments: TxtSegmentMeta[],
  charOffset: number,
): number {
  if (segments.length === 0) return 0;
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const seg = segments[mid];
    if (charOffset < seg.charStart) {
      hi = mid - 1;
    } else if (charOffset >= seg.charEnd && mid < segments.length - 1) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return Math.max(0, Math.min(lo, segments.length - 1));
}

export async function resolveTxtAnchor(
  anchor: TxtAnchorPayload | null,
  savedRevision: string | null | undefined,
  currentRevision: string,
  savedProgression: number | null | undefined,
  segments: TxtSegmentMeta[],
  loadSegmentText: (index: number) => Promise<string>,
): Promise<TxtAnchorResolution> {
  if (segments.length === 0) {
    return { kind: 'reset', segmentIndex: 0, localCharOffset: 0, reason: '文档为空' };
  }

  // Content revision mismatch: never silently attach stale exact offset (ADR-0002 §2.1).
  if (savedRevision && currentRevision && savedRevision !== currentRevision) {
    if (typeof savedProgression === 'number' && Number.isFinite(savedProgression) && savedProgression > 0) {
      const totalChars = segments[segments.length - 1].charEnd;
      const approxChar = Math.floor(Math.min(1, Math.max(0, savedProgression)) * totalChars);
      const segIndex = findSegmentForCharOffset(segments, approxChar);
      return {
        kind: 'degraded_progression',
        segmentIndex: segIndex,
        localCharOffset: Math.max(0, approxChar - segments[segIndex].charStart),
        reason: '文件内容或编码已变化，已按大致阅读进度降级恢复。',
      };
    }
    return {
      kind: 'reset',
      segmentIndex: 0,
      localCharOffset: 0,
      reason: '文件内容或编码已变化，原精确阅读锚点已失效，已回到开头。',
    };
  }

  if (!anchor) {
    if (typeof savedProgression === 'number' && savedProgression > 0) {
      const totalChars = segments[segments.length - 1].charEnd;
      const approxChar = Math.floor(Math.min(1, savedProgression) * totalChars);
      const segIndex = findSegmentForCharOffset(segments, approxChar);
      return {
        kind: 'degraded_progression',
        segmentIndex: segIndex,
        localCharOffset: Math.max(0, approxChar - segments[segIndex].charStart),
        reason: '未找到精确锚点，已按大致阅读进度恢复。',
      };
    }
    return { kind: 'exact', segmentIndex: 0, localCharOffset: 0 };
  }

  const segIndex = findSegmentForCharOffset(segments, anchor.char_offset);
  const seg = segments[segIndex];
  const text = await loadSegmentText(segIndex);
  const local = Math.max(0, Math.min(anchor.char_offset - seg.charStart, text.length));

  const actualPrefix = text.slice(Math.max(0, local - anchor.prefix_snippet.length), local);
  const actualSuffix = text.slice(local, local + anchor.suffix_snippet.length);
  const hashMatches =
    anchor.snippet_hash === computeSnippetHash(actualPrefix, actualSuffix) &&
    actualPrefix === anchor.prefix_snippet &&
    actualSuffix === anchor.suffix_snippet;

  if (hashMatches) {
    return { kind: 'exact', segmentIndex: segIndex, localCharOffset: local };
  }

  // Try exact snippet match within the target segment before degrading.
  const combined = `${anchor.prefix_snippet}${anchor.suffix_snippet}`;
  if (combined.length >= 6) {
    const found = text.indexOf(combined);
    if (found >= 0) {
      return {
        kind: 'exact',
        segmentIndex: segIndex,
        localCharOffset: found + anchor.prefix_snippet.length,
      };
    }
  }

  return {
    kind: 'degraded_progression',
    segmentIndex: segIndex,
    localCharOffset: local,
    reason: '原位置上下文校验未完全匹配，已降级定位到附近段落。',
  };
}

export function splitSegmentParagraphs(text: string): TxtParagraph[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const paragraphs: TxtParagraph[] = [];
  let cursor = 0;
  let index = 0;

  while (cursor <= normalized.length) {
    const nextNl = normalized.indexOf('\n', cursor);
    const end = nextNl < 0 ? normalized.length : nextNl;
    const rawLine = normalized.slice(cursor, end);
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      const leadTrim = rawLine.indexOf(trimmed);
      const startChar = cursor + Math.max(0, leadTrim);
      const endChar = startChar + trimmed.length;
      paragraphs.push({
        index,
        text: trimmed,
        startChar,
        endChar,
        isHeading: detectChapterHeading(trimmed) !== null,
      });
      index += 1;
    }
    if (nextNl < 0) break;
    cursor = nextNl + 1;
  }

  return paragraphs;
}

export function buildParagraphHighlightRuns(
  paraText: string,
  paraStartChar: number,
  highlights: TxtHighlightRange[],
  searchHighlight?: { start: number; end: number } | null,
): TxtTextRun[] {
  const paraEnd = paraStartChar + paraText.length;
  const active = highlights.filter((h) => h.end > paraStartChar && h.start < paraEnd);
  const hasSearch = Boolean(
    searchHighlight && searchHighlight.end > paraStartChar && searchHighlight.start < paraEnd,
  );
  if (active.length === 0 && !hasSearch) {
    return [{ text: paraText }];
  }

  const points = new Set<number>([0, paraText.length]);
  for (const h of active) {
    points.add(Math.max(0, h.start - paraStartChar));
    points.add(Math.min(paraText.length, h.end - paraStartChar));
  }
  if (hasSearch && searchHighlight) {
    points.add(Math.max(0, searchHighlight.start - paraStartChar));
    points.add(Math.min(paraText.length, searchHighlight.end - paraStartChar));
  }

  const sorted = Array.from(points).sort((a, b) => a - b);
  const runs: TxtTextRun[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (b <= a) continue;
    const absA = paraStartChar + a;
    const absB = paraStartChar + b;
    const noteMatch = active.find((h) => h.start <= absA && h.end >= absB);
    const isSearchMatch = Boolean(
      hasSearch && searchHighlight && searchHighlight.start <= absA && searchHighlight.end >= absB,
    );
    runs.push({
      text: paraText.slice(a, b),
      noteId: noteMatch?.id,
      color: noteMatch?.color,
      isSearchMatch,
    });
  }
  return runs;
}

export function bomLengthForEncoding(head: Uint8Array, encoding: TxtEffectiveEncoding): number {
  if (encoding === 'utf-8' && head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    return 3;
  }
  if (encoding === 'utf-16le' && head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
    return 2;
  }
  if (encoding === 'utf-16be' && head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
    return 2;
  }
  return 0;
}

/**
 * Finds the last newline byte boundary (exclusive end index) inside a raw byte
 * chunk for any of the 6 supported TXT encodings.
 *
 * In UTF-8, GB18030, GBK, Big5, and Shift-JIS, 0x0A ('\n') never occurs as a
 * trail byte of a multi-byte sequence, so splitting right after 0x0A is always
 * an exact character boundary. In UTF-16LE/BE, '\n' is a 2-byte aligned unit.
 */
export function findLastNewlineByteBoundary(
  bytes: Uint8Array,
  encoding: TxtEffectiveEncoding,
): number {
  if (encoding === 'utf-16le') {
    const evenLen = bytes.length - (bytes.length % 2);
    for (let i = evenLen - 2; i >= 0; i -= 2) {
      if (bytes[i] === 0x0a && bytes[i + 1] === 0x00) {
        return i + 2;
      }
    }
    return -1;
  }
  if (encoding === 'utf-16be') {
    const evenLen = bytes.length - (bytes.length % 2);
    for (let i = evenLen - 2; i >= 0; i -= 2) {
      if (bytes[i] === 0x00 && bytes[i + 1] === 0x0a) {
        return i + 2;
      }
    }
    return -1;
  }
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    if (bytes[i] === 0x0a) {
      return i + 1;
    }
  }
  return -1;
}
