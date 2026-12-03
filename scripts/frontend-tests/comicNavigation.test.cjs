const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const buildRoot = process.env.FRONTEND_TEST_BUILD_DIR;
if (!buildRoot) {
  throw new Error('FRONTEND_TEST_BUILD_DIR is required; run through scripts/test-frontend.mjs');
}

const comic = require(path.join(buildRoot, 'compiled', 'features', 'reader', 'comic', 'comicNavigation.js'));

test('page urls encode each path segment and keep slashes', () => {
  assert.equal(
    comic.comicPageUrl('http://epub.localhost/book/abc/', 'Chapter 2/01.jpg'),
    'http://epub.localhost/book/abc/Chapter%202/01.jpg',
  );
});

test('right-to-left taps the left side to move forward', () => {
  assert.equal(comic.turnDelta('left', 'ltr'), -1);
  assert.equal(comic.turnDelta('right', 'ltr'), 1);
  assert.equal(comic.turnDelta('left', 'rtl'), 1);
  assert.equal(comic.turnDelta('right', 'rtl'), -1);
  assert.equal(comic.stepPage(0, 3, 1), 1);
  assert.equal(comic.stepPage(0, 3, -1), 0);
});

test('progress stays on the same page key when the archive changes around it', () => {
  const pages = [
    { index: 0, key: 'a.jpg', chapter_index: 0, entry_crc32: 1 },
    { index: 1, key: 'b.jpg', chapter_index: 0, entry_crc32: 2 },
  ];
  const exact = comic.restoreComicPage(
    pages,
    { pageIndex: 1, pageKey: 'b.jpg', entryCrc32: 2, progression: 1, contentRevision: 'cbz:same' },
    'cbz:same',
  );
  assert.equal(exact.kind, 'exact');
  assert.equal(exact.index, 1);

  const moved = comic.restoreComicPage(
    [{ index: 0, key: 'b.jpg', chapter_index: 0, entry_crc32: 2 }],
    { pageIndex: 5, pageKey: 'b.jpg', entryCrc32: 2, progression: 0.9, contentRevision: 'cbz:old' },
    'cbz:new',
  );
  assert.equal(moved.kind, 'same_page');
  assert.equal(moved.index, 0);

  const nearest = comic.restoreComicPage(
    pages,
    { pageIndex: 9, pageKey: 'gone.jpg', entryCrc32: 9, progression: 0, contentRevision: 'cbz:old' },
    'cbz:new',
  );
  assert.equal(nearest.kind, 'nearest');
  assert.equal(nearest.index, 0);
});

test('fixed page payload keeps the page key and refuses a non-json progress blob', () => {
  const payload = comic.fixedPagePayload({ index: 3, key: 'ch/01.jpg', chapter_index: 1, entry_crc32: 7 });
  const parsed = JSON.parse(payload);
  assert.equal(parsed.page_index, 3);
  assert.equal(parsed.page_key, 'ch/01.jpg');
  assert.equal(parsed.entry_crc32, 7);
  assert.equal(comic.parseFixedPage('not-json'), null);
  assert.equal(comic.parseFixedPage(payload).pageKey, 'ch/01.jpg');
});
