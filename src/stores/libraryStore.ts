import { create } from 'zustand';
import type { BookSummary } from '../types/models';
import {
  selectImportSources,
  selectComicFolder,
  inspectImportSources,
  commitImportCandidates,
  listBooks,
  relocateBook,
  deleteBook,
} from '../lib/tauri';

interface LibraryState {
  books: BookSummary[];
  isLoading: boolean;
  error: string | null;

  loadBooks: () => Promise<void>;
  importFromDialog: () => Promise<void>;
  importComicFolder: () => Promise<void>;
  relocateSource: (bookId: string) => Promise<void>;
  removeBook: (bookId: string) => Promise<void>;
  clearError: () => void;
}

export const useLibraryStore = create<LibraryState>((set) => {
  // Each operation owns one slot until its complete async chain finishes. A
  // refresh started by import/relocate therefore cannot clear the loading
  // state belonging to the outer operation.
  let activeOperations = 0;
  let nextOperationId = 0;
  let latestOperationId = 0;
  let latestListRequestId = 0;
  let latestErrorOperationId = 0;

  const beginOperation = () => {
    const operationId = ++nextOperationId;
    latestOperationId = operationId;
    latestErrorOperationId = operationId;
    activeOperations += 1;
    set({ isLoading: true, error: null });
    return operationId;
  };

  const finishOperation = () => {
    activeOperations = Math.max(0, activeOperations - 1);
    set({ isLoading: activeOperations > 0 });
  };

  const setOperationError = (operationId: number, error: unknown) => {
    if (operationId !== latestOperationId || operationId < latestErrorOperationId) return;
    set({ error: userFacingError(error) });
  };

  const refreshBooks = async (): Promise<{ operationId: number; succeeded: boolean }> => {
    const operationId = beginOperation();
    const requestId = ++latestListRequestId;
    try {
      const books = await listBooks();
      // Only the newest list request may replace shelf data. Older requests
      // can finish after a retry or a mutation-triggered refresh.
      if (requestId === latestListRequestId) {
        set({ books });
      }
      return { operationId, succeeded: true };
    } catch (err) {
      if (requestId === latestListRequestId) {
        setOperationError(operationId, err);
      }
      return { operationId, succeeded: false };
    } finally {
      finishOperation();
    }
  };

  const importChosenSources = async (
    choose: () => Promise<Awaited<ReturnType<typeof selectImportSources>>>,
  ) => {
    const operationId = beginOperation();
    try {
      const sources = await choose();
      if (sources.length === 0) return; // user cancelled

      const inspection = await inspectImportSources({ sources });
      const importable = inspection.candidates.filter((c) => c.importable);
      const rejected = inspection.candidates.filter((c) => !c.importable);

      let importError: unknown | null =
        rejected.length > 0
          ? new Error(rejected[0].reason ?? 'BOOK_PARSE_FAILED: 所选文件无法导入')
          : null;

      if (importable.length > 0) {
        const result = await commitImportCandidates({
          inspectionId: inspection.inspection_id,
          selections: importable.map((c) => ({ candidate_id: c.candidate_id })),
        });
        if (result.failed.length > 0 && importError === null) {
          importError = new Error(result.failed[0].error);
        }
      } else {
        // Consume inspection with empty selection so Android SAF permissions are released.
        await commitImportCandidates({
          inspectionId: inspection.inspection_id,
          selections: [],
        }).catch(() => undefined);
      }

      // Refresh even after a partial batch. Keep the refresh operation's
      // generation so a newer operation or clearError can win the race.
      const refresh = await refreshBooks();
      if (importError !== null && refresh.succeeded) {
        setOperationError(refresh.operationId, importError);
      }
    } catch (err) {
      setOperationError(operationId, err);
    } finally {
      finishOperation();
    }
  };

  return {
    books: [],
    isLoading: false,
    error: null,

    loadBooks: async () => {
      await refreshBooks();
    },

    importFromDialog: () => importChosenSources(selectImportSources),
    importComicFolder: () => importChosenSources(selectComicFolder),

    relocateSource: async (bookId) => {
      const operationId = beginOperation();
      try {
        const sources = await selectImportSources();
        if (sources.length === 0) return;
        await relocateBook({ bookId, source: sources[0] });
        await refreshBooks();
      } catch (err) {
        setOperationError(operationId, err);
      } finally {
        finishOperation();
      }
    },

    clearError: () => {
      // Prevent an already-running operation from resurfacing a dismissed
      // error; the next operation receives a newer generation.
      latestErrorOperationId = latestOperationId + 1;
      set({ error: null });
    },

    removeBook: async (bookId) => {
      const operationId = beginOperation();
      try {
        await deleteBook({ bookId });
        // Remove from local shelf immediately, then refresh so an older
        // in-flight list response cannot reintroduce the deleted card.
        set((state) => ({
          books: state.books.filter((b) => b.id !== bookId),
        }));
        await refreshBooks();
      } catch (err) {
        setOperationError(operationId, err);
      } finally {
        finishOperation();
      }
    },
  };
});

function userFacingError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('SAF_PERMISSION_DENIED:')) {
    return '无法保留 Android 文件读取权限，请重新选择书籍文件，并确认文件提供方允许持续访问。';
  }
  if (message.startsWith('BOOK_RELOCATION_MISMATCH:')) {
    return '所选文件与原书籍不匹配，请重新选择正确的文件。';
  }
  return message;
}
