// Format-agnostic reader host (ADR-0002 §3): dispatches to the active format
// adapter by book format / declared capabilities instead of hardcoding EPUB.
import type { BookFormat, FormatCapabilities, TxtBookEncodingState } from '../../types/models';
import { ComicReader } from './ComicReader';
import { EpubReader } from './EpubReader';
import { TxtReader } from './TxtReader';

export interface ReaderHostProps {
  bookId: string;
  bookTitle: string;
  format: BookFormat;
  bookRootUrl: string;
  capabilities?: FormatCapabilities;
  txtEncoding?: TxtBookEncodingState | null;
  contentRevision?: string | null;
  initialHref?: string;
  initialCharOffset?: number;
  onClose: () => void;
}

export function ReaderHost({
  bookId,
  bookTitle,
  format,
  bookRootUrl,
  txtEncoding,
  contentRevision,
  initialHref,
  initialCharOffset,
  onClose,
}: ReaderHostProps) {
  if (format === 'txt') {
    const fallbackEncoding: TxtBookEncodingState = txtEncoding ?? {
      book_id: bookId,
      encoding_override: 'auto',
      detected_encoding: 'utf-8',
      effective_encoding: 'utf-8',
      content_revision: '',
      updated_at: 0,
    };
    return (
      <TxtReader
        key={bookId}
        bookId={bookId}
        bookTitle={bookTitle}
        bookRootUrl={bookRootUrl}
        initialEncoding={fallbackEncoding}
        initialCharOffset={initialCharOffset}
        onClose={onClose}
      />
    );
  }

  if (format === 'cbz') {
    return (
      <ComicReader
        key={bookId}
        bookId={bookId}
        bookTitle={bookTitle}
        bookRootUrl={bookRootUrl}
        onClose={onClose}
      />
    );
  }

  if (format === 'epub') {
    return (
      <EpubReader
        key={bookId}
        bookId={bookId}
        bookTitle={bookTitle}
        epubRootUrl={bookRootUrl}
        initialHref={initialHref}
        contentRevision={contentRevision}
        onClose={onClose}
      />
    );
  }

  return (
    <div className="flex h-screen w-screen flex-col items-center justify-center gap-4 bg-paper p-6 text-center text-ink">
      <p className="font-reading text-lg">暂不支持打开 {format.toUpperCase()} 格式</p>
      <p className="text-sm text-muted">该格式将在后续阶段解锁。</p>
      <button
        type="button"
        onClick={onClose}
        className="rounded-xl border border-line bg-surface px-4 py-2 text-sm text-ink hover:bg-subtle"
      >
        返回书架
      </button>
    </div>
  );
}
