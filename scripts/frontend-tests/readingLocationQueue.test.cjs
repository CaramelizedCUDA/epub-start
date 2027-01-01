const assert = require('node:assert/strict');
const path = require('node:path');
const { test, afterEach } = require('node:test');

const buildRoot = process.env.FRONTEND_TEST_BUILD_DIR;
if (!buildRoot) {
  throw new Error('FRONTEND_TEST_BUILD_DIR is required; run through scripts/test-frontend.mjs');
}

const ipc = require(path.join(buildRoot, 'compiled/lib/tauri.js'));
const { createKeyedSerialQueue } = require(path.join(buildRoot, 'compiled/lib/keyedSerialQueue.js'));
const { saveReadingLocationInOrder } = require(path.join(buildRoot, 'compiled/features/reader/readingLocationQueue.js'));
const { deleteNoteInOrder, updateNoteInOrder } = require(path.join(buildRoot, 'compiled/features/reader/noteMutationQueue.js'));

const tick = () => new Promise((resolve) => setImmediate(resolve));
const gate = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const location = (bookId, progression) => ({
  bookId,
  locationKind: 'fixed_page',
  locationVersion: 1,
  locationPayload: JSON.stringify({ progression }),
  contentRevision: 'rev',
  progression,
});

afterEach(() => {
  ipc.resetReaderIpc();
});

test('a close flush waits behind an in-flight save for the same book and stays last', async () => {
  const first = gate();
  const events = [];
  ipc.setReaderIpc({
    saveReadingLocation: (args) => {
      events.push(`start:${args.progression}`);
      if (args.progression === 0.1) {
        return first.promise.then(() => {
          events.push('end:0.1');
          return {};
        });
      }
      return Promise.resolve().then(() => {
        events.push(`end:${args.progression}`);
        return {};
      });
    },
  });
  const save = saveReadingLocationInOrder(location('A', 0.1));
  const flush = saveReadingLocationInOrder(location('A', 0.9));
  await tick();
  try {
    assert.deepEqual(events, ['start:0.1'], 'the close flush must not start before the earlier save settles');
  } finally {
    first.resolve();
    await Promise.all([save, flush]);
  }
  assert.deepEqual(events, ['start:0.1', 'end:0.1', 'start:0.9', 'end:0.9']);
});

test('a failed save does not starve later saves for the same book', async () => {
  const first = gate();
  const events = [];
  ipc.setReaderIpc({
    saveReadingLocation: (args) => {
      events.push(args.progression);
      if (args.progression === 0.1) return first.promise;
      return Promise.resolve({});
    },
  });
  const failing = saveReadingLocationInOrder(location('A', 0.1));
  const next = saveReadingLocationInOrder(location('A', 0.2));
  await tick();
  assert.deepEqual(events, [0.1]);
  first.reject(new Error('controlled failure'));
  await assert.rejects(failing, /controlled failure/);
  await assert.doesNotReject(next);
  assert.deepEqual(events, [0.1, 0.2]);
});

test('different books save without waiting for each other', async () => {
  const blocked = gate();
  const finished = [];
  ipc.setReaderIpc({
    saveReadingLocation: (args) => {
      if (args.bookId === 'A') {
        return blocked.promise.then(() => {
          finished.push('A');
          return {};
        });
      }
      return Promise.resolve().then(() => {
        finished.push('B');
        return {};
      });
    },
  });
  const saveA = saveReadingLocationInOrder(location('A', 0.5));
  const saveB = saveReadingLocationInOrder(location('B', 0.5));
  await saveB;
  assert.deepEqual(finished, ['B']);
  blocked.resolve();
  await saveA;
  assert.deepEqual(finished, ['B', 'A']);
});

test('rapid updates and deletes of one note stay in action order', async () => {
  const blocked = gate();
  const calls = [];
  ipc.setReaderIpc({
    updateNote: (args) => {
      calls.push(`update:${args.note.color}`);
      return blocked.promise.then(() => ({ ...args.note }));
    },
    deleteNote: () => {
      calls.push('delete');
      return Promise.resolve();
    },
  });
  const update = updateNoteInOrder({ note: { id: 'note-1', color: 'red' } });
  const remove = deleteNoteInOrder('note-1');
  await tick();
  try {
    assert.deepEqual(calls, ['update:red'], 'the delete must wait for the earlier update on the same note');
  } finally {
    blocked.resolve();
    await Promise.all([update, remove]);
  }
  assert.deepEqual(calls, ['update:red', 'delete']);
});

test('a synchronous task failure releases the next task for that key', async () => {
  const queue = createKeyedSerialQueue();
  const order = [];
  const first = queue('key', () => {
    order.push('first');
    throw new Error('sync failure');
  });
  const second = queue('key', async () => {
    order.push('second');
    return 'ok';
  });
  await assert.rejects(first, /sync failure/);
  assert.equal(await second, 'ok');
  assert.deepEqual(order, ['first', 'second']);
});
