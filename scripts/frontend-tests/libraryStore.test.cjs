const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const buildRoot = process.env.FRONTEND_TEST_BUILD_DIR;
if (!buildRoot) {
  throw new Error('FRONTEND_TEST_BUILD_DIR is required; run through scripts/test-frontend.mjs');
}

const compiledRoot = path.join(buildRoot, 'compiled');
const { useLibraryStore } = require(path.join(compiledRoot, 'stores', 'libraryStore.js'));
const { resetLibraryIpc, setLibraryIpc } = require(path.join(compiledRoot, 'lib', 'tauri.js'));

function makeBook(id) {
  return {
    id,
    title: `Book ${id}`,
    authors: [],
    format: 'epub',
    cover_cache_path: null,
    file_size_bytes: 1,
    last_modified_ts: 1,
    package_identifier: null,
    status: 'available',
    status_detail: null,
    added_at: 1,
    updated_at: 1,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function resetFixture() {
  resetLibraryIpc();
  useLibraryStore.setState({ books: [], isLoading: false, error: null });
}

test('newer list request wins when an older response arrives later', async () => {
  resetFixture();
  const requests = [];
  setLibraryIpc({
    listBooks: () => {
      const request = deferred();
      requests.push(request);
      return request.promise;
    },
  });

  const olderLoad = useLibraryStore.getState().loadBooks();
  const newerLoad = useLibraryStore.getState().loadBooks();
  assert.equal(requests.length, 2);
  assert.equal(useLibraryStore.getState().isLoading, true);

  requests[1].resolve([makeBook('new')]);
  await newerLoad;
  assert.deepEqual(useLibraryStore.getState().books.map((book) => book.id), ['new']);

  requests[0].resolve([makeBook('old')]);
  await olderLoad;
  assert.deepEqual(useLibraryStore.getState().books.map((book) => book.id), ['new']);
});

test('loading count remains active until all concurrent requests settle', async () => {
  resetFixture();
  const requests = [];
  setLibraryIpc({
    listBooks: () => {
      const request = deferred();
      requests.push(request);
      return request.promise;
    },
  });

  const firstLoad = useLibraryStore.getState().loadBooks();
  const secondLoad = useLibraryStore.getState().loadBooks();
  assert.equal(useLibraryStore.getState().isLoading, true);

  requests[0].resolve([]);
  await firstLoad;
  assert.equal(useLibraryStore.getState().isLoading, true);

  requests[1].resolve([]);
  await secondLoad;
  assert.equal(useLibraryStore.getState().isLoading, false);
});

test('delete refresh cannot reintroduce a book from a stale in-flight list', async () => {
  resetFixture();
  const deleted = makeBook('deleted');
  const survivor = makeBook('survivor');
  useLibraryStore.setState({ books: [deleted, survivor] });

  const requests = [];
  setLibraryIpc({
    listBooks: () => {
      const request = deferred();
      requests.push(request);
      return request.promise;
    },
    deleteBook: async ({ bookId }) => {
      assert.equal(bookId, 'deleted');
      return 'deleted';
    },
  });

  const staleLoad = useLibraryStore.getState().loadBooks();
  await waitFor(() => requests.length === 1, 'the stale list request');

  const remove = useLibraryStore.getState().removeBook('deleted');
  await waitFor(() => requests.length === 2, 'the post-delete refresh');
  assert.deepEqual(useLibraryStore.getState().books.map((book) => book.id), ['survivor']);

  requests[1].resolve([survivor]);
  await remove;
  assert.equal(useLibraryStore.getState().isLoading, true);

  requests[0].resolve([deleted, survivor]);
  await staleLoad;
  assert.deepEqual(useLibraryStore.getState().books.map((book) => book.id), ['survivor']);
  assert.equal(useLibraryStore.getState().isLoading, false);
});

test('loading failure clears its slot and the next load recovers the shelf', async () => {
  resetFixture();
  let attempt = 0;
  const recovered = makeBook('recovered');
  setLibraryIpc({
    listBooks: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('temporary list failure');
      return [recovered];
    },
  });

  await useLibraryStore.getState().loadBooks();
  assert.equal(useLibraryStore.getState().isLoading, false);
  assert.equal(useLibraryStore.getState().error, 'temporary list failure');

  useLibraryStore.getState().clearError();
  assert.equal(useLibraryStore.getState().error, null);
  await useLibraryStore.getState().loadBooks();
  assert.deepEqual(useLibraryStore.getState().books.map((book) => book.id), ['recovered']);
  assert.equal(useLibraryStore.getState().error, null);
  assert.equal(useLibraryStore.getState().isLoading, false);
});

test('partial import refreshes the shelf and preserves the import failure', async () => {
  resetFixture();
  const imported = makeBook('imported');
  const sources = [
    { source_locator: 'C:/books/imported.epub', source_kind: 'desktop_path' },
    { source_locator: 'C:/books/failing.txt', source_kind: 'desktop_path' },
  ];
  let listCalls = 0;
  setLibraryIpc({
    selectImportSources: async () => sources,
    inspectImportSources: async () => ({
      inspection_id: 'insp-1',
      candidates: [
        {
          candidate_id: 'c1',
          suggested_title: 'imported',
          detected_format: 'epub',
          file_size_bytes: 100,
          detected_encoding: null,
          importable: true,
          reason: null,
        },
        {
          candidate_id: 'c2',
          suggested_title: 'failing',
          detected_format: 'txt',
          file_size_bytes: 200,
          detected_encoding: 'utf-8',
          importable: true,
          reason: null,
        },
      ],
    }),
    commitImportCandidates: async ({ inspectionId, selections }) => {
      assert.equal(inspectionId, 'insp-1');
      assert.equal(selections.length, 2);
      return {
        imported: [imported],
        failed: [{ candidate_id: 'c2', suggested_title: 'failing', error: 'temporary import failure' }],
      };
    },
    listBooks: async () => {
      listCalls += 1;
      return [imported];
    },
  });

  await useLibraryStore.getState().importFromDialog();

  assert.equal(listCalls, 1);
  assert.deepEqual(useLibraryStore.getState().books.map((book) => book.id), ['imported']);
  assert.equal(useLibraryStore.getState().error, 'temporary import failure');
  assert.equal(useLibraryStore.getState().isLoading, false);
});

test('rejected unsupported candidate consumes inspection and surfaces stable reason', async () => {
  resetFixture();
  let commitSelections = null;
  setLibraryIpc({
    selectImportSources: async () => [{ source_locator: 'C:/books/comic.pdf', source_kind: 'desktop_path' }],
    inspectImportSources: async () => ({
      inspection_id: 'insp-pdf',
      candidates: [
        {
          candidate_id: 'c-pdf',
          suggested_title: 'comic',
          detected_format: 'pdf',
          file_size_bytes: 100,
          detected_encoding: null,
          importable: false,
          reason: 'FORMAT_NOT_SUPPORTED: PDF support is not unlocked in P3.1',
        },
      ],
    }),
    commitImportCandidates: async ({ selections }) => {
      commitSelections = selections;
      return { imported: [], failed: [] };
    },
    listBooks: async () => [],
  });

  await useLibraryStore.getState().importFromDialog();

  assert.deepEqual(commitSelections, []);
  assert.equal(
    useLibraryStore.getState().error,
    'FORMAT_NOT_SUPPORTED: PDF support is not unlocked in P3.1',
  );
});
