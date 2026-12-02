const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const buildRoot = process.env.FRONTEND_TEST_BUILD_DIR;
if (!buildRoot) {
  throw new Error('FRONTEND_TEST_BUILD_DIR is required; run through scripts/test-frontend.mjs');
}

const compiledRoot = path.join(buildRoot, 'compiled');
const txtEngine = require(path.join(compiledRoot, 'features', 'reader', 'txt', 'txtEngine.js'));
const { TxtStreamBook } = require(path.join(compiledRoot, 'features', 'reader', 'txt', 'txtStreamLoader.js'));

test('chapter heading heuristics match CJK/English/Japanese headings and reject long prose', () => {
  assert.equal(txtEngine.detectChapterHeading('第一章 星海的彼端'), '第一章 星海的彼端');
  assert.equal(txtEngine.detectChapterHeading('  序章 终末停滞委员会  '), '序章 终末停滞委员会');
  assert.equal(txtEngine.detectChapterHeading('Chapter 12: Arrival'), 'Chapter 12: Arrival');
  assert.equal(txtEngine.detectChapterHeading('第2話 図書館の秘密'), '第2話 図書館の秘密');
  assert.equal(txtEngine.detectChapterHeading('这是一段普通正文，没有任何章节标题前缀。'), null);
  assert.equal(txtEngine.detectChapterHeading('第一章 ' + '很长的正文对话'.repeat(15)), null);
});

test('strict UTF-8 validator with final flush rejects trailing truncated multibyte sequence', () => {
  const validUtf8 = Buffer.from('第一章 星空测试', 'utf8');
  // Split right inside a 3-byte UTF-8 character across chunks: must still pass!
  assert.equal(
    txtEngine.isStrictUtf8WithFlush([
      new Uint8Array(validUtf8.subarray(0, 4)),
      new Uint8Array(validUtf8.subarray(4)),
    ]),
    true,
  );

  // ADR-0002 P3 regression: [0x61, 0x62, 0x63, 0xC3] must FAIL on final flush
  assert.equal(
    txtEngine.isStrictUtf8WithFlush([new Uint8Array([0x61, 0x62, 0x63, 0xc3])]),
    false,
  );
});

test('txt_anchor resolves exact match and degrades honestly when content_revision changes', async () => {
  const seg0Text = '第一章 起点\n\n夜色渐深，街灯微亮，旧书页散发油墨气息。';
  const seg1Text = '第二章 续篇\n\n远方的钟楼响起十二下低沉的报时声。';
  const segments = [
    { index: 0, byteStart: 0, byteEnd: 100, charStart: 0, charEnd: seg0Text.length, chapterTitle: '第一章 起点' },
    { index: 1, byteStart: 100, byteEnd: 200, charStart: seg0Text.length, charEnd: seg0Text.length + seg1Text.length, chapterTitle: '第二章 续篇' },
  ];
  const texts = [seg0Text, seg1Text];
  const load = async (i) => texts[i];

  const anchor = txtEngine.buildTxtAnchor(seg1Text, segments[1], 10, 1, 'utf-8');
  const exact = await txtEngine.resolveTxtAnchor(
    anchor,
    'sha256:aaa:enc:utf-8',
    'sha256:aaa:enc:utf-8',
    0.6,
    segments,
    load,
  );
  assert.equal(exact.kind, 'exact');
  assert.equal(exact.segmentIndex, 1);
  assert.equal(exact.localCharOffset, 10);

  // When file or encoding changes (content_revision mismatch), MUST NOT return exact!
  const degraded = await txtEngine.resolveTxtAnchor(
    anchor,
    'sha256:aaa:enc:utf-8',
    'sha256:aaa:enc:gb18030',
    0.5,
    segments,
    load,
  );
  assert.equal(degraded.kind, 'degraded_progression');
  assert.ok(degraded.reason.includes('编码已变化'));
});

test('paragraph highlight runs slice pure text accurately without overlap corruption', () => {
  const runs = txtEngine.buildParagraphHighlightRuns(
    '夜色渐深，街灯微亮。',
    10,
    [{ id: 'n1', start: 12, end: 16, color: '#fef08a' }],
    { start: 15, end: 18 },
  );
  assert.equal(runs.map((r) => r.text).join(''), '夜色渐深，街灯微亮。');
  assert.equal(runs.some((r) => r.noteId === 'n1' && r.color === '#fef08a'), true);
  assert.equal(runs.some((r) => r.isSearchMatch === true), true);
});

test('newline byte boundary finder respects UTF-8, UTF-16LE, UTF-16BE, and MBCS encodings', () => {
  const utf8 = new Uint8Array(Buffer.from('第一行\n第二行', 'utf8'));
  const cut8 = txtEngine.findLastNewlineByteBoundary(utf8, 'utf-8');
  assert.equal(Buffer.from(utf8.subarray(0, cut8)).toString('utf8'), '第一行\n');

  const utf16le = new Uint8Array(Buffer.from('A\nB', 'utf16le'));
  const cut16le = txtEngine.findLastNewlineByteBoundary(utf16le, 'utf-16le');
  assert.equal(cut16le, 4);
  assert.equal(Buffer.from(utf16le.subarray(0, cut16le)).toString('utf16le'), 'A\n');

  // UTF-16BE for "A\nB": 00 41 00 0A 00 42
  const utf16be = new Uint8Array([0x00, 0x41, 0x00, 0x0a, 0x00, 0x42]);
  assert.equal(txtEngine.findLastNewlineByteBoundary(utf16be, 'utf-16be'), 4);
});

test('TxtStreamBook streams via range query params only, builds multi-segment index, and searches', async () => {
  const blocks = [];
  for (let i = 1; i <= 12; i += 1) {
    blocks.push(`第${i}章 流式章节\n\n` + `这是第${i}章的正文内容，包含关键线索星海信号。\n`.repeat(120));
  }
  const fullBytes = Buffer.from(blocks.join('\n'), 'utf8');
  const rangeCalls = [];

  const originalFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    const rangeMatch = /[?&]range=(\d+)-(\d+)/.exec(String(url));
    assert.ok(rangeMatch, `expected range query param in ${url}`);
    assert.ok(!init.headers || !(init.headers.Range || init.headers.range), 'must not use a Range header (Android WebView double-slices it)');
    rangeCalls.push(`bytes=${rangeMatch[1]}-${rangeMatch[2]}`);
    const [s, e] = [Number(rangeMatch[1]), Number(rangeMatch[2])];
    const end = Math.min(fullBytes.length - 1, e);
    const slice = fullBytes.subarray(s, end + 1);
    return {
      ok: true,
      status: 206,
      headers: {
        get: (name) => {
          const k = name.toLowerCase();
          if (k === 'content-range') return `bytes ${s}-${end}/${fullBytes.length}`;
          if (k === 'content-length') return String(slice.length);
          return null;
        },
      },
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      text: async () => slice.toString('utf8'),
    };
  };

  try {
    const stream = new TxtStreamBook('http://epub.localhost/book/txt1/', 'utf-8');
    const idx = await stream.buildIndex();
    assert.equal(idx.totalBytes, fullBytes.length);
    assert.ok(idx.segments.length >= 2, `expected multi-segment split, got ${idx.segments.length}`);
    assert.equal(idx.toc.length, 12);
    assert.equal(idx.toc[0].title, '第1章 流式章节');
    assert.ok(rangeCalls.length >= 1);

    const lastSegText = await stream.loadSegmentText(idx.segments.length - 1);
    assert.ok(lastSegText.includes('第12章'));

    const search = await stream.searchInBook('第12章 流式章节');
    assert.equal(search.hits.length, 1);
    assert.ok(search.hits[0].snippet.includes('第12章'));
  } finally {
    global.fetch = originalFetch;
  }
});
