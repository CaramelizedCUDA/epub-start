use rusqlite::{Connection, Result as SqliteResult};

const V1_SCHEMA: &str = r#"
CREATE TABLE books (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  authors_json TEXT NOT NULL DEFAULT '[]',
  format TEXT NOT NULL CHECK (format IN ('epub', 'txt', 'pdf', 'cbz', 'cbr')),
  cover_cache_path TEXT,
  source_locator TEXT NOT NULL UNIQUE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('desktop_path', 'android_content_uri')),
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes >= 0),
  last_modified_ts INTEGER NOT NULL,
  package_identifier TEXT,
  status TEXT NOT NULL CHECK (status IN ('available', 'missing', 'error')),
  status_detail TEXT,
  added_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE reading_progress (
  book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  location_cfi TEXT,
  progression REAL,
  updated_at INTEGER NOT NULL,
  CHECK (progression IS NULL OR (progression >= 0.0 AND progression <= 1.0))
);

CREATE TABLE notes (
  id TEXT PRIMARY KEY NOT NULL,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  cfi_start TEXT NOT NULL,
  cfi_end TEXT NOT NULL,
  selected_text TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_books_status_updated_at ON books(status, updated_at DESC);
CREATE INDEX idx_books_title ON books(title COLLATE NOCASE);
CREATE INDEX idx_books_source_locator ON books(source_locator);
CREATE INDEX idx_notes_book_id ON notes(book_id);
"#;

const V2_SCHEMA: &str = r#"
CREATE TABLE source_cache_entries (
  book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  cache_path TEXT NOT NULL,
  source_locator TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes >= 0),
  last_modified_ts INTEGER NOT NULL,
  head_sample BLOB NOT NULL CHECK (length(head_sample) <= 4096),
  cache_size_bytes INTEGER NOT NULL CHECK (cache_size_bytes >= 0),
  last_accessed_at INTEGER NOT NULL
);

CREATE TABLE series (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE book_series (
  book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
  volume_label TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE tag_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE tags (
  id TEXT PRIMARY KEY NOT NULL,
  group_id TEXT REFERENCES tag_groups(id) ON DELETE SET NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(group_id, name)
);

CREATE TABLE book_tags (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(book_id, tag_id)
);

CREATE TABLE series_tags (
  series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(series_id, tag_id)
);

CREATE TABLE global_reading_settings (
  singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
  theme TEXT NOT NULL CHECK (theme IN ('light', 'sepia', 'dark')),
  font_family TEXT NOT NULL CHECK (font_family IN ('publisher', 'serif', 'sans', 'system')),
  font_size_percent INTEGER NOT NULL CHECK (font_size_percent BETWEEN 75 AND 200),
  line_height_percent INTEGER NOT NULL CHECK (line_height_percent BETWEEN 100 AND 250),
  margin_percent INTEGER NOT NULL CHECK (margin_percent BETWEEN 0 AND 20),
  flow TEXT NOT NULL CHECK (flow IN ('paginated', 'scrolled')),
  spread TEXT NOT NULL CHECK (spread IN ('auto', 'none', 'always')),
  updated_at INTEGER NOT NULL
);

INSERT INTO global_reading_settings (
  singleton_id, theme, font_family, font_size_percent, line_height_percent,
  margin_percent, flow, spread, updated_at
) VALUES (1, 'dark', 'publisher', 100, 150, 5, 'paginated', 'auto', 0);

CREATE TABLE book_reading_settings (
  book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  theme TEXT CHECK (theme IS NULL OR theme IN ('light', 'sepia', 'dark')),
  font_family TEXT CHECK (font_family IS NULL OR font_family IN ('publisher', 'serif', 'sans', 'system')),
  font_size_percent INTEGER CHECK (font_size_percent IS NULL OR font_size_percent BETWEEN 75 AND 200),
  line_height_percent INTEGER CHECK (line_height_percent IS NULL OR line_height_percent BETWEEN 100 AND 250),
  margin_percent INTEGER CHECK (margin_percent IS NULL OR margin_percent BETWEEN 0 AND 20),
  flow TEXT CHECK (flow IS NULL OR flow IN ('paginated', 'scrolled')),
  spread TEXT CHECK (spread IS NULL OR spread IN ('auto', 'none', 'always')),
  updated_at INTEGER NOT NULL
);

ALTER TABLE notes ADD COLUMN cfi_range TEXT;

CREATE TABLE search_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  spine_index INTEGER NOT NULL,
  href TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  cfi TEXT,
  UNIQUE(book_id, spine_index)
);

CREATE VIRTUAL TABLE search_documents_fts USING fts5(
  title, body, content='search_documents', content_rowid='id', tokenize='trigram'
);

CREATE TABLE search_index_state (
  book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  fingerprint_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'building', 'ready', 'error')),
  indexed_documents INTEGER NOT NULL DEFAULT 0,
  total_documents INTEGER NOT NULL DEFAULT 0,
  error_detail TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_book_series_series_order ON book_series(series_id, sort_order);
CREATE INDEX idx_tags_group_name ON tags(group_id, name);
CREATE INDEX idx_book_tags_tag ON book_tags(tag_id, book_id);
CREATE INDEX idx_series_tags_tag ON series_tags(tag_id, series_id);
CREATE INDEX idx_search_documents_book_spine ON search_documents(book_id, spine_index);
"#;

const V3_SCHEMA: &str = r#"
ALTER TABLE global_reading_settings ADD COLUMN font_size_px INTEGER NOT NULL DEFAULT 16 CHECK (font_size_px BETWEEN 12 AND 32);
ALTER TABLE global_reading_settings ADD COLUMN line_height_multiplier REAL NOT NULL DEFAULT 1 CHECK (line_height_multiplier BETWEEN 1.0 AND 3.0);
ALTER TABLE global_reading_settings ADD COLUMN paragraph_spacing_multiplier REAL NOT NULL DEFAULT 0 CHECK (paragraph_spacing_multiplier BETWEEN 0 AND 2.0);
ALTER TABLE global_reading_settings ADD COLUMN text_indent_em REAL NOT NULL DEFAULT 2 CHECK (text_indent_em BETWEEN 0 AND 4.0);
ALTER TABLE global_reading_settings ADD COLUMN margin_top_px INTEGER NOT NULL DEFAULT 48 CHECK (margin_top_px BETWEEN 0 AND 100);
ALTER TABLE global_reading_settings ADD COLUMN margin_bottom_px INTEGER NOT NULL DEFAULT 48 CHECK (margin_bottom_px BETWEEN 0 AND 100);
ALTER TABLE global_reading_settings ADD COLUMN margin_left_percent INTEGER NOT NULL DEFAULT 3 CHECK (margin_left_percent BETWEEN 0 AND 20);
ALTER TABLE global_reading_settings ADD COLUMN margin_right_percent INTEGER NOT NULL DEFAULT 3 CHECK (margin_right_percent BETWEEN 0 AND 20);
ALTER TABLE global_reading_settings ADD COLUMN max_column_width_px INTEGER NOT NULL DEFAULT 720 CHECK (max_column_width_px BETWEEN 300 AND 1200);

ALTER TABLE book_reading_settings ADD COLUMN font_size_px INTEGER CHECK (font_size_px IS NULL OR (font_size_px BETWEEN 12 AND 32));
ALTER TABLE book_reading_settings ADD COLUMN line_height_multiplier REAL CHECK (line_height_multiplier IS NULL OR (line_height_multiplier BETWEEN 1.0 AND 3.0));
ALTER TABLE book_reading_settings ADD COLUMN paragraph_spacing_multiplier REAL CHECK (paragraph_spacing_multiplier IS NULL OR (paragraph_spacing_multiplier BETWEEN 0 AND 2.0));
ALTER TABLE book_reading_settings ADD COLUMN text_indent_em REAL CHECK (text_indent_em IS NULL OR (text_indent_em BETWEEN 0 AND 4.0));
ALTER TABLE book_reading_settings ADD COLUMN margin_top_px INTEGER CHECK (margin_top_px IS NULL OR (margin_top_px BETWEEN 0 AND 100));
ALTER TABLE book_reading_settings ADD COLUMN margin_bottom_px INTEGER CHECK (margin_bottom_px IS NULL OR (margin_bottom_px BETWEEN 0 AND 100));
ALTER TABLE book_reading_settings ADD COLUMN margin_left_percent INTEGER CHECK (margin_left_percent IS NULL OR (margin_left_percent BETWEEN 0 AND 20));
ALTER TABLE book_reading_settings ADD COLUMN margin_right_percent INTEGER CHECK (margin_right_percent IS NULL OR (margin_right_percent BETWEEN 0 AND 20));
ALTER TABLE book_reading_settings ADD COLUMN max_column_width_px INTEGER CHECK (max_column_width_px IS NULL OR (max_column_width_px BETWEEN 300 AND 1200));

UPDATE global_reading_settings SET
  font_size_px = CAST(MIN(MAX(ROUND(font_size_percent / 100.0 * 16), 12), 32) AS INTEGER),
  line_height_multiplier = MIN(MAX(line_height_percent / 100.0, 1.0), 3.0),
  paragraph_spacing_multiplier = 0.5,
  text_indent_em = 2.0,
  margin_left_percent = MIN(MAX(margin_percent, 0), 20),
  margin_right_percent = MIN(MAX(margin_percent, 0), 20)
WHERE singleton_id = 1;

UPDATE book_reading_settings SET
  font_size_px = CASE WHEN font_size_percent IS NULL THEN NULL ELSE CAST(MIN(MAX(ROUND(font_size_percent / 100.0 * 16), 12), 32) AS INTEGER) END,
  line_height_multiplier = CASE WHEN line_height_percent IS NULL THEN NULL ELSE MIN(MAX(line_height_percent / 100.0, 1.0), 3.0) END,
  margin_left_percent = CASE WHEN margin_percent IS NULL THEN NULL ELSE MIN(MAX(margin_percent, 0), 20) END,
  margin_right_percent = CASE WHEN margin_percent IS NULL THEN NULL ELSE MIN(MAX(margin_percent, 0), 20) END;

CREATE TABLE global_reading_settings_v3 (
  singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
  theme TEXT NOT NULL CHECK (theme IN ('light', 'sepia', 'dark')),
  font_family TEXT NOT NULL CHECK (font_family IN ('publisher', 'serif', 'sans', 'system')),
  font_size_percent INTEGER NOT NULL CHECK (font_size_percent BETWEEN 75 AND 200),
  line_height_percent INTEGER NOT NULL CHECK (line_height_percent BETWEEN 100 AND 250),
  margin_percent INTEGER NOT NULL CHECK (margin_percent BETWEEN 0 AND 20),
  flow TEXT NOT NULL CHECK (flow IN ('paginated', 'scrolled')),
  spread TEXT NOT NULL CHECK (spread IN ('auto', 'none', 'always')),
  updated_at INTEGER NOT NULL,
  font_size_px INTEGER NOT NULL DEFAULT 16 CHECK (font_size_px BETWEEN 12 AND 32),
  line_height_multiplier REAL NOT NULL DEFAULT 1.5 CHECK (line_height_multiplier BETWEEN 1.0 AND 3.0),
  paragraph_spacing_multiplier REAL NOT NULL DEFAULT 0.5 CHECK (paragraph_spacing_multiplier BETWEEN 0 AND 2.0),
  text_indent_em REAL NOT NULL DEFAULT 2.0 CHECK (text_indent_em BETWEEN 0 AND 4.0),
  margin_top_px INTEGER NOT NULL DEFAULT 48 CHECK (margin_top_px BETWEEN 0 AND 100),
  margin_bottom_px INTEGER NOT NULL DEFAULT 48 CHECK (margin_bottom_px BETWEEN 0 AND 100),
  margin_left_percent INTEGER NOT NULL DEFAULT 3 CHECK (margin_left_percent BETWEEN 0 AND 20),
  margin_right_percent INTEGER NOT NULL DEFAULT 3 CHECK (margin_right_percent BETWEEN 0 AND 20),
  max_column_width_px INTEGER NOT NULL DEFAULT 720 CHECK (max_column_width_px BETWEEN 300 AND 1200)
);

INSERT INTO global_reading_settings_v3 SELECT * FROM global_reading_settings;
DROP TABLE global_reading_settings;
ALTER TABLE global_reading_settings_v3 RENAME TO global_reading_settings;
"#;

// V3 preserves legacy margin values during upgrades. A database created from
// scratch also passes through the V2 seed row, so V4 normalizes only that
// untouched seed row to the documented V3 defaults without rewriting a user's
// existing settings.
const V4_SCHEMA: &str = r#"
UPDATE global_reading_settings SET
  margin_left_percent = 3,
  margin_right_percent = 3
WHERE singleton_id = 1
  AND theme = 'dark'
  AND font_family = 'publisher'
  AND font_size_percent = 100
  AND line_height_percent = 150
  AND margin_percent = 5
  AND flow = 'paginated'
  AND spread = 'auto'
  AND updated_at = 0
  AND margin_left_percent = 5
  AND margin_right_percent = 5;
"#;

const V5_SCHEMA: &str = r#"
CREATE TABLE book_reading_state (
  book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL CHECK (started_at >= 0),
  last_read_at INTEGER NOT NULL CHECK (last_read_at >= started_at)
);

INSERT INTO book_reading_state (book_id, started_at, last_read_at)
SELECT book_id, updated_at, updated_at
FROM reading_progress;

CREATE TABLE reading_activity_sessions (
  id TEXT PRIMARY KEY,
  recorded_book_id TEXT NOT NULL,
  book_id TEXT REFERENCES books(id) ON DELETE SET NULL,
  book_title TEXT NOT NULL,
  book_authors_json TEXT NOT NULL,
  series_id_snapshot TEXT,
  series_name_snapshot TEXT,
  series_volume_label_snapshot TEXT,
  state TEXT NOT NULL CHECK (state IN ('visible', 'paused', 'ended')),
  started_at INTEGER NOT NULL CHECK (started_at >= 0),
  last_observed_at INTEGER NOT NULL CHECK (last_observed_at >= started_at),
  last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0),
  ended_at INTEGER,
  CHECK (ended_at IS NULL OR ended_at >= started_at),
  CHECK (
    (state = 'ended' AND ended_at IS NOT NULL)
    OR (state IN ('visible', 'paused') AND ended_at IS NULL)
  )
);

CREATE TABLE reading_presence_segments (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES reading_activity_sessions(id) ON DELETE CASCADE,
  local_date TEXT NOT NULL CHECK (length(local_date) = 10),
  utc_offset_minutes INTEGER NOT NULL CHECK (utc_offset_minutes BETWEEN -840 AND 840),
  started_at INTEGER NOT NULL CHECK (started_at >= 0),
  confirmed_until_at INTEGER NOT NULL CHECK (confirmed_until_at >= started_at),
  closed_at INTEGER,
  CHECK (closed_at IS NULL OR closed_at = confirmed_until_at)
);

CREATE INDEX idx_book_reading_state_last_read
  ON book_reading_state(last_read_at DESC, book_id);
CREATE INDEX idx_reading_activity_recorded_book
  ON reading_activity_sessions(recorded_book_id, started_at DESC);
CREATE INDEX idx_reading_activity_live_book
  ON reading_activity_sessions(book_id, started_at DESC);
CREATE INDEX idx_reading_presence_local_date
  ON reading_presence_segments(local_date, started_at);
CREATE INDEX idx_reading_presence_session
  ON reading_presence_segments(session_id, started_at);
CREATE UNIQUE INDEX idx_reading_presence_one_open
  ON reading_presence_segments(session_id) WHERE closed_at IS NULL;
"#;

const V6_SCHEMA: &str = r#"
ALTER TABLE reading_progress ADD COLUMN location_kind TEXT
  CHECK (location_kind IS NULL OR location_kind IN ('epub_cfi', 'txt_anchor', 'fixed_page'));
ALTER TABLE reading_progress ADD COLUMN location_version INTEGER
  CHECK (location_version IS NULL OR location_version >= 1);
ALTER TABLE reading_progress ADD COLUMN location_payload TEXT;
ALTER TABLE reading_progress ADD COLUMN content_revision TEXT;

UPDATE reading_progress
  SET location_kind = 'epub_cfi', location_version = 1
  WHERE location_cfi IS NOT NULL AND location_kind IS NULL;

CREATE TABLE global_fixed_page_settings (
  singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
  theme TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('light', 'sepia', 'dark')),
  fit_mode TEXT NOT NULL DEFAULT 'fit_width' CHECK (fit_mode IN ('fit_width', 'fit_height', 'fit_page', 'original')),
  page_layout TEXT NOT NULL DEFAULT 'single' CHECK (page_layout IN ('single', 'double', 'continuous_vertical')),
  reading_direction TEXT NOT NULL DEFAULT 'ltr' CHECK (reading_direction IN ('ltr', 'rtl')),
  cover_single_page INTEGER NOT NULL DEFAULT 1 CHECK (cover_single_page IN (0, 1)),
  page_gap_px INTEGER NOT NULL DEFAULT 8 CHECK (page_gap_px BETWEEN 0 AND 48),
  updated_at INTEGER NOT NULL
);

INSERT INTO global_fixed_page_settings (
  singleton_id, theme, fit_mode, page_layout, reading_direction, cover_single_page, page_gap_px, updated_at
) VALUES (1, 'dark', 'fit_width', 'single', 'ltr', 1, 8, 0);

CREATE TABLE book_fixed_page_settings (
  book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  theme TEXT CHECK (theme IS NULL OR theme IN ('light', 'sepia', 'dark')),
  fit_mode TEXT CHECK (fit_mode IS NULL OR fit_mode IN ('fit_width', 'fit_height', 'fit_page', 'original')),
  page_layout TEXT CHECK (page_layout IS NULL OR page_layout IN ('single', 'double', 'continuous_vertical')),
  reading_direction TEXT CHECK (reading_direction IS NULL OR reading_direction IN ('ltr', 'rtl')),
  cover_single_page INTEGER CHECK (cover_single_page IS NULL OR cover_single_page IN (0, 1)),
  page_gap_px INTEGER CHECK (page_gap_px IS NULL OR page_gap_px BETWEEN 0 AND 48),
  updated_at INTEGER NOT NULL
);

CREATE TABLE txt_book_metadata (
  book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  encoding_override TEXT NOT NULL DEFAULT 'auto'
    CHECK (encoding_override IN ('auto', 'utf-8', 'gb18030', 'big5', 'shift_jis', 'utf-16le', 'utf-16be')),
  detected_encoding TEXT NOT NULL DEFAULT 'utf-8'
    CHECK (detected_encoding IN ('utf-8', 'gb18030', 'big5', 'shift_jis', 'utf-16le', 'utf-16be')),
  content_revision TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE books_v6 (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  authors_json TEXT NOT NULL DEFAULT '[]',
  format TEXT NOT NULL CHECK (format IN ('epub', 'txt', 'pdf', 'cbz', 'cbr')),
  cover_cache_path TEXT,
  source_locator TEXT NOT NULL UNIQUE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('desktop_path', 'android_content_uri', 'managed_original')),
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes >= 0),
  last_modified_ts INTEGER NOT NULL,
  package_identifier TEXT,
  status TEXT NOT NULL CHECK (status IN ('available', 'missing', 'error')),
  status_detail TEXT,
  added_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO books_v6 (
  id, title, authors_json, format, cover_cache_path, source_locator, source_kind,
  file_size_bytes, last_modified_ts, package_identifier, status, status_detail, added_at, updated_at
)
SELECT
  id, title, authors_json, format, cover_cache_path, source_locator, source_kind,
  file_size_bytes, last_modified_ts, package_identifier, status, status_detail, added_at, updated_at
FROM books;

DROP TABLE books;
ALTER TABLE books_v6 RENAME TO books;

CREATE INDEX idx_books_status_updated_at ON books(status, updated_at DESC);
CREATE INDEX idx_books_title ON books(title COLLATE NOCASE);
CREATE INDEX idx_books_source_locator ON books(source_locator);

CREATE TABLE notes_v6 (
  id TEXT PRIMARY KEY NOT NULL,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  anchor_kind TEXT NOT NULL DEFAULT 'epub_cfi'
    CHECK (anchor_kind IN ('epub_cfi', 'txt_range', 'pdf_text_range', 'page_bookmark')),
  anchor_payload TEXT,
  content_revision TEXT,
  cfi_start TEXT,
  cfi_end TEXT,
  cfi_range TEXT,
  selected_text TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (anchor_kind = 'epub_cfi' AND cfi_start IS NOT NULL AND cfi_end IS NOT NULL)
    OR (anchor_kind IN ('txt_range', 'pdf_text_range', 'page_bookmark') AND anchor_payload IS NOT NULL)
  )
);

INSERT INTO notes_v6 (
  id, book_id, anchor_kind, anchor_payload, content_revision,
  cfi_start, cfi_end, cfi_range, selected_text, content, color, created_at, updated_at
)
SELECT
  id, book_id, 'epub_cfi', NULL, NULL,
  cfi_start, cfi_end, cfi_range, selected_text, content, color, created_at, updated_at
FROM notes;

DROP TABLE notes;
ALTER TABLE notes_v6 RENAME TO notes;

CREATE INDEX idx_notes_book_id ON notes(book_id);

CREATE TABLE search_documents_v6 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  locator_kind TEXT NOT NULL DEFAULT 'epub_spine'
    CHECK (locator_kind IN ('epub_spine', 'txt_segment', 'pdf_page')),
  locator_key TEXT NOT NULL,
  locator_payload TEXT NOT NULL,
  spine_index INTEGER,
  href TEXT,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  cfi TEXT,
  UNIQUE(book_id, locator_kind, locator_key),
  CHECK (
    (locator_kind = 'epub_spine' AND spine_index IS NOT NULL AND href IS NOT NULL)
    OR (locator_kind IN ('txt_segment', 'pdf_page'))
  )
);

INSERT INTO search_documents_v6 (
  id, book_id, locator_kind, locator_key, locator_payload,
  spine_index, href, title, body, cfi
)
SELECT
  id,
  book_id,
  'epub_spine',
  CAST(spine_index AS TEXT),
  json_object('spine_index', spine_index, 'href', href),
  spine_index,
  href,
  title,
  body,
  cfi
FROM search_documents;

DROP TABLE search_documents_fts;
DROP TABLE search_documents;
ALTER TABLE search_documents_v6 RENAME TO search_documents;

CREATE UNIQUE INDEX idx_search_documents_epub_spine_unique
  ON search_documents(book_id, spine_index)
  WHERE spine_index IS NOT NULL;
CREATE INDEX idx_search_documents_book_locator
  ON search_documents(book_id, locator_kind, locator_key);

CREATE VIRTUAL TABLE search_documents_fts USING fts5(
  title, body, content='search_documents', content_rowid='id', tokenize='trigram'
);
INSERT INTO search_documents_fts(search_documents_fts) VALUES ('rebuild');
"#;

// Data-only migration: the reading position now lives in location_kind /
// location_version / location_payload / content_revision, and V6 only labelled
// the legacy rows (kind + version) without copying the CFI out of
// location_cfi. Copy it here so every historical EPUB position is readable
// through the single locator representation. The legacy column is left exactly
// as it was; production code neither reads nor writes it any more.
const V7_SCHEMA: &str = r#"
UPDATE reading_progress
  SET location_kind = 'epub_cfi', location_version = 1
  WHERE location_kind IS NULL AND location_cfi IS NOT NULL;

UPDATE reading_progress
  SET location_payload = location_cfi
  WHERE location_kind = 'epub_cfi'
    AND location_payload IS NULL
    AND location_cfi IS NOT NULL;
"#;

pub fn run_migrations(conn: &Connection) -> SqliteResult<()> {
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;

    let version: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='_migrations'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);

    if version == 0 {
        conn.execute_batch(
            "CREATE TABLE _migrations (
                version INTEGER PRIMARY KEY NOT NULL,
                applied_at INTEGER NOT NULL
            );",
        )?;
    }

    let current: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM _migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);

    if current < 1 {
        // Wrap the full V1 migration in a transaction so a partial failure
        // leaves the database unchanged rather than producing a half-migrated
        // state that causes permanent startup failures.
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let result = (|| -> SqliteResult<()> {
            conn.execute_batch(V1_SCHEMA)?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO _migrations (version, applied_at) VALUES (1, ?1)",
                [now],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT;")?,
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(e);
            }
        }
    }

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM _migrations",
        [],
        |row| row.get(0),
    )?;
    if current < 2 {
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let result = (|| -> SqliteResult<()> {
            conn.execute_batch(V2_SCHEMA)?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO _migrations (version, applied_at) VALUES (2, ?1)",
                [now],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT;")?,
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(error);
            }
        }
    }

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM _migrations",
        [],
        |row| row.get(0),
    )?;
    if current < 3 {
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let result = (|| -> SqliteResult<()> {
            conn.execute_batch(V3_SCHEMA)?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO _migrations (version, applied_at) VALUES (3, ?1)",
                [now],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT;")?,
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(error);
            }
        }
    }

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM _migrations",
        [],
        |row| row.get(0),
    )?;
    if current < 4 {
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let result = (|| -> SqliteResult<()> {
            conn.execute_batch(V4_SCHEMA)?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO _migrations (version, applied_at) VALUES (4, ?1)",
                [now],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT;")?,
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(error);
            }
        }
    }

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM _migrations",
        [],
        |row| row.get(0),
    )?;
    if current < 5 {
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let result = (|| -> SqliteResult<()> {
            conn.execute_batch(V5_SCHEMA)?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO _migrations (version, applied_at) VALUES (5, ?1)",
                [now],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT;")?,
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(error);
            }
        }
    }

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM _migrations",
        [],
        |row| row.get(0),
    )?;
    if current < 6 {
        // SQLite ignores PRAGMA foreign_keys inside transactions.
        // Disable outside BEGIN IMMEDIATE, verify foreign_key_check before COMMIT,
        // and unconditionally re-enable afterwards.
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let v6_result = (|| -> SqliteResult<()> {
            conn.execute_batch("BEGIN IMMEDIATE;")?;
            let inner = (|| -> SqliteResult<()> {
                conn.execute_batch(V6_SCHEMA)?;
                let fk_violations: i64 = {
                    let mut stmt = conn.prepare("PRAGMA foreign_key_check;")?;
                    let mut rows = stmt.query([])?;
                    let mut count = 0i64;
                    while rows.next()?.is_some() {
                        count += 1;
                    }
                    count
                };
                if fk_violations > 0 {
                    return Err(rusqlite::Error::SqliteFailure(
                        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
                        Some(format!(
                            "V6 foreign_key_check failed with {fk_violations} violation(s)"
                        )),
                    ));
                }
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|duration| duration.as_millis() as i64)
                    .unwrap_or(0);
                conn.execute(
                    "INSERT INTO _migrations (version, applied_at) VALUES (6, ?1)",
                    [now],
                )?;
                Ok(())
            })();
            match inner {
                Ok(()) => conn.execute_batch("COMMIT;")?,
                Err(error) => {
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Err(error);
                }
            }
            Ok(())
        })();
        let reenable = conn.execute_batch("PRAGMA foreign_keys = ON;");
        v6_result?;
        reenable?;
    }

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM _migrations",
        [],
        |row| row.get(0),
    )?;
    if current < 7 {
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let result = (|| -> SqliteResult<()> {
            conn.execute_batch(V7_SCHEMA)?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO _migrations (version, applied_at) VALUES (7, ?1)",
                [now],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT;")?,
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(error);
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn test_v1_migration_creates_all_tables() {
        let conn = Connection::open_in_memory().unwrap();
        run_migrations(&conn).unwrap();

        let tables: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();

        assert!(tables.contains(&"_migrations".to_string()));
        assert!(tables.contains(&"books".to_string()));
        assert!(tables.contains(&"reading_progress".to_string()));
        assert!(tables.contains(&"notes".to_string()));
        assert!(tables.contains(&"series".to_string()));
        assert!(tables.contains(&"tags".to_string()));
        assert!(tables.contains(&"global_reading_settings".to_string()));
        assert!(tables.contains(&"search_documents_fts".to_string()));
    }

    #[test]
    fn test_v1_upgrade_preserves_phase_one_data() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        conn.execute_batch(V1_SCHEMA).unwrap();
        conn.execute("INSERT INTO _migrations VALUES (1, 0)", [])
            .unwrap();
        conn.execute(
            "INSERT INTO books VALUES ('b','Title','[]','epub',NULL,'/book.epub','desktop_path',1,2,NULL,'available',NULL,3,4)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO reading_progress VALUES ('b','epubcfi(/6/2)',0.5,5)",
            [],
        )
        .unwrap();

        run_migrations(&conn).unwrap();

        assert_eq!(
            conn.query_row("SELECT title FROM books WHERE id='b'", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "Title"
        );
        assert_eq!(
            conn.query_row(
                "SELECT location_cfi FROM reading_progress WHERE book_id='b'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "epubcfi(/6/2)"
        );
        // V7 copies the historical CFI into the single locator representation.
        assert_eq!(
            conn.query_row(
                "SELECT location_kind, location_version, location_payload
                 FROM reading_progress WHERE book_id='b'",
                [],
                |row| Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?
                ))
            )
            .unwrap(),
            ("epub_cfi".to_string(), 1, "epubcfi(/6/2)".to_string())
        );
        assert_eq!(
            conn.query_row("SELECT MAX(version) FROM _migrations", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            7
        );
    }

    #[test]
    fn test_v3_converts_legacy_reading_settings() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        conn.execute_batch(V1_SCHEMA).unwrap();
        conn.execute_batch(V2_SCHEMA).unwrap();
        conn.execute("INSERT INTO _migrations VALUES (1, 0)", [])
            .unwrap();
        conn.execute("INSERT INTO _migrations VALUES (2, 0)", [])
            .unwrap();
        conn.execute(
            "UPDATE global_reading_settings SET theme='sepia', font_family='sans', font_size_percent=175, line_height_percent=250, margin_percent=20, flow='scrolled', spread='always', updated_at=99",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO books VALUES ('b','Title','[]','epub',NULL,'/book.epub','desktop_path',1,2,NULL,'available',NULL,3,4)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO book_reading_settings (book_id,theme,font_family,font_size_percent,line_height_percent,margin_percent,flow,spread,updated_at) VALUES ('b','light','system',125,NULL,7,'paginated','none',11)",
            [],
        )
        .unwrap();

        run_migrations(&conn).unwrap();

        conn.query_row(
            "SELECT theme,font_family,font_size_px,line_height_multiplier,paragraph_spacing_multiplier,text_indent_em,margin_top_px,margin_bottom_px,margin_left_percent,margin_right_percent,max_column_width_px,flow,spread,updated_at FROM global_reading_settings",
            [],
            |row| {
                assert_eq!(row.get::<_, String>(0)?, "sepia");
                assert_eq!(row.get::<_, String>(1)?, "sans");
                assert_eq!(row.get::<_, i64>(2)?, 28);
                assert_eq!(row.get::<_, f64>(3)?, 2.5);
                assert_eq!(row.get::<_, f64>(4)?, 0.5);
                assert_eq!(row.get::<_, f64>(5)?, 2.0);
                assert_eq!(row.get::<_, i64>(6)?, 48);
                assert_eq!(row.get::<_, i64>(7)?, 48);
                assert_eq!(row.get::<_, i64>(8)?, 20);
                assert_eq!(row.get::<_, i64>(9)?, 20);
                assert_eq!(row.get::<_, i64>(10)?, 720);
                assert_eq!(row.get::<_, String>(11)?, "scrolled");
                assert_eq!(row.get::<_, String>(12)?, "always");
                assert_eq!(row.get::<_, i64>(13)?, 99);
                Ok(())
            },
        )
        .unwrap();
        conn.query_row(
            "SELECT theme,font_family,font_size_px,line_height_multiplier,paragraph_spacing_multiplier,text_indent_em,margin_top_px,margin_bottom_px,margin_left_percent,margin_right_percent,max_column_width_px,flow,spread,updated_at FROM book_reading_settings WHERE book_id='b'",
            [],
            |row| {
                assert_eq!(row.get::<_, String>(0)?, "light");
                assert_eq!(row.get::<_, String>(1)?, "system");
                assert_eq!(row.get::<_, Option<i64>>(2)?, Some(20));
                assert_eq!(row.get::<_, Option<f64>>(3)?, None);
                assert_eq!(row.get::<_, Option<f64>>(4)?, None);
                assert_eq!(row.get::<_, Option<f64>>(5)?, None);
                assert_eq!(row.get::<_, Option<i64>>(6)?, None);
                assert_eq!(row.get::<_, Option<i64>>(7)?, None);
                assert_eq!(row.get::<_, Option<i64>>(8)?, Some(7));
                assert_eq!(row.get::<_, Option<i64>>(9)?, Some(7));
                assert_eq!(row.get::<_, Option<i64>>(10)?, None);
                assert_eq!(row.get::<_, Option<String>>(11)?, Some("paginated".into()));
                assert_eq!(row.get::<_, Option<String>>(12)?, Some("none".into()));
                assert_eq!(row.get::<_, i64>(13)?, 11);
                Ok(())
            },
        )
        .unwrap();
        let line_height_default: String = conn
            .query_row(
                "SELECT dflt_value FROM pragma_table_info('global_reading_settings') WHERE name='line_height_multiplier'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(line_height_default, "1.5");
    }

    #[test]
    fn test_v1_migration_is_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        run_migrations(&conn).unwrap();
        // second run should not fail
        run_migrations(&conn).unwrap();
    }

    #[test]
    fn test_v1_indexes_exist() {
        let conn = Connection::open_in_memory().unwrap();
        run_migrations(&conn).unwrap();

        let indexes: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();

        assert!(indexes
            .iter()
            .any(|i| i.contains("idx_books_status_updated_at")));
        assert!(indexes.iter().any(|i| i.contains("idx_books_title")));
        assert!(indexes
            .iter()
            .any(|i| i.contains("idx_books_source_locator")));
        assert!(indexes.iter().any(|i| i.contains("idx_notes_book_id")));
    }

    #[test]
    fn test_v2_failure_rolls_back_every_v2_object() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        conn.execute_batch(V1_SCHEMA).unwrap();
        conn.execute("INSERT INTO _migrations VALUES (1, 0)", [])
            .unwrap();
        conn.execute_batch("CREATE TABLE series (conflict INTEGER);")
            .unwrap();

        assert!(run_migrations(&conn).is_err());
        assert_eq!(
            conn.query_row("SELECT MAX(version) FROM _migrations", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let source_cache_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='source_cache_entries'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(source_cache_exists, 0);
    }

    #[test]
    fn test_v2_cascade_removes_all_book_owned_rows() {
        let conn = Connection::open_in_memory().unwrap();
        run_migrations(&conn).unwrap();
        conn.execute(
            "INSERT INTO books VALUES ('b','Title','[]','epub',NULL,'/book.epub','desktop_path',1,2,NULL,'available',NULL,3,4)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO reading_progress (book_id,location_cfi,progression,updated_at) VALUES ('b',NULL,NULL,1)",
            [],
        )
            .unwrap();
        conn.execute(
            "INSERT INTO notes (id,book_id,cfi_start,cfi_end,selected_text,content,color,created_at,updated_at,cfi_range) VALUES ('n','b','a','b','','','#112233',1,1,NULL)",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO series VALUES ('s','Series',1,1)", [])
            .unwrap();
        conn.execute("INSERT INTO book_series VALUES ('b','s','',0)", [])
            .unwrap();
        conn.execute("INSERT INTO tags VALUES ('t',NULL,'Tag','#112233',1,1)", [])
            .unwrap();
        conn.execute("INSERT INTO book_tags VALUES ('b','t')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO book_reading_settings (book_id,updated_at) VALUES ('b',1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO source_cache_entries VALUES ('b','cache','/book.epub',1,2,X'',1,1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO search_documents (book_id,locator_kind,locator_key,locator_payload,spine_index,href,title,body,cfi) VALUES ('b','epub_spine','0','{}',0,'a','','text',NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO search_index_state VALUES ('b','{}','ready',1,1,NULL,1)",
            [],
        )
        .unwrap();

        conn.execute("DELETE FROM books WHERE id='b'", []).unwrap();
        for table in [
            "reading_progress",
            "notes",
            "book_series",
            "book_tags",
            "book_reading_settings",
            "source_cache_entries",
            "search_documents",
            "search_index_state",
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0, "{table} was not cascade deleted");
        }
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM series", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM tags", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn test_v1_failure_rolls_back_every_v1_object() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        // Force V1 to fail only after `books` and `reading_progress` have been
        // created. This makes the assertions below prove transactional rollback
        // instead of merely observing an early failure before any V1 DDL ran.
        conn.execute_batch("CREATE TABLE notes (conflict INTEGER);")
            .unwrap();

        assert!(run_migrations(&conn).is_err());
        assert_eq!(
            conn.query_row(
                "SELECT COALESCE(MAX(version), 0) FROM _migrations",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        for rolled_back_table in ["books", "reading_progress"] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [rolled_back_table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(exists, 0, "{rolled_back_table} was not rolled back");
        }
        let preexisting_conflict_table_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='notes'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(preexisting_conflict_table_exists, 1);
    }

    #[test]
    fn test_v3_failure_rolls_back_every_v3_object() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        conn.execute_batch(V1_SCHEMA).unwrap();
        conn.execute_batch(V2_SCHEMA).unwrap();
        conn.execute("INSERT INTO _migrations VALUES (1, 0)", [])
            .unwrap();
        conn.execute("INSERT INTO _migrations VALUES (2, 0)", [])
            .unwrap();
        conn.execute_batch("CREATE TABLE global_reading_settings_v3 (conflict INTEGER NOT NULL);")
            .unwrap();

        assert!(run_migrations(&conn).is_err());
        assert_eq!(
            conn.query_row("SELECT MAX(version) FROM _migrations", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        let v3_column_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('global_reading_settings') WHERE name='font_size_px'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(v3_column_count, 0);
    }

    #[test]
    fn test_v4_default_normalization_rolls_back_after_commit_step_failure() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        conn.execute_batch(V1_SCHEMA).expect("v1");
        conn.execute_batch(V2_SCHEMA).expect("v2");
        conn.execute_batch(V3_SCHEMA).expect("v3");
        conn.execute_batch(
            "INSERT INTO _migrations VALUES (1, 0);
             INSERT INTO _migrations VALUES (2, 0);
             INSERT INTO _migrations VALUES (3, 0);",
        )
        .unwrap();
        conn.execute(
            "UPDATE global_reading_settings SET margin_left_percent=5, margin_right_percent=5",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_v4_migration BEFORE INSERT ON _migrations
             WHEN NEW.version = 4
             BEGIN SELECT RAISE(ABORT, 'forced v4 failure'); END;",
        )
        .unwrap();

        assert!(run_migrations(&conn).is_err());
        assert_eq!(
            conn.query_row("SELECT MAX(version) FROM _migrations", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            3
        );
        let margins: (i64, i64) = conn
            .query_row(
                "SELECT margin_left_percent,margin_right_percent FROM global_reading_settings",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(margins, (5, 5));
    }

    #[test]
    fn test_v5_migration_creates_reading_activity_tables() {
        let conn = Connection::open_in_memory().unwrap();
        run_migrations(&conn).unwrap();

        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM _migrations", [], |row| row.get(0))
            .unwrap();
        assert!(version >= 5, "V5 migration was not applied");

        for table in [
            "book_reading_state",
            "reading_activity_sessions",
            "reading_presence_segments",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "{table} was not created by V5");
        }
    }

    #[test]
    fn test_v5_upgrade_seeds_book_reading_state_from_existing_progress() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        conn.execute_batch(V1_SCHEMA).unwrap();
        conn.execute_batch(V2_SCHEMA).unwrap();
        conn.execute_batch(V3_SCHEMA).unwrap();
        conn.execute_batch(V4_SCHEMA).unwrap();
        conn.execute_batch(
            "INSERT INTO _migrations VALUES (1, 0);
             INSERT INTO _migrations VALUES (2, 0);
             INSERT INTO _migrations VALUES (3, 0);
             INSERT INTO _migrations VALUES (4, 0);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO books VALUES ('b','Title','[]','epub',NULL,'/book.epub','desktop_path',1,2,NULL,'available',NULL,3,4)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO reading_progress VALUES ('b','epubcfi(/6/2)',0.5,1234)",
            [],
        )
        .unwrap();

        run_migrations(&conn).unwrap();

        let seeded: (i64, i64) = conn
            .query_row(
                "SELECT started_at,last_read_at FROM book_reading_state WHERE book_id='b'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(seeded, (1234, 1234));
    }

    #[test]
    fn test_v5_failure_rolls_back_every_v5_object() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        conn.execute_batch(V1_SCHEMA).unwrap();
        conn.execute_batch(V2_SCHEMA).unwrap();
        conn.execute_batch(V3_SCHEMA).unwrap();
        conn.execute_batch(V4_SCHEMA).unwrap();
        conn.execute_batch(
            "INSERT INTO _migrations VALUES (1, 0);
             INSERT INTO _migrations VALUES (2, 0);
             INSERT INTO _migrations VALUES (3, 0);
             INSERT INTO _migrations VALUES (4, 0);
             CREATE TRIGGER fail_v5_migration BEFORE INSERT ON _migrations
             WHEN NEW.version = 5
             BEGIN SELECT RAISE(ABORT, 'forced v5 failure'); END;",
        )
        .unwrap();

        assert!(run_migrations(&conn).is_err());
        assert_eq!(
            conn.query_row("SELECT MAX(version) FROM _migrations", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            4
        );
        for table in [
            "book_reading_state",
            "reading_activity_sessions",
            "reading_presence_segments",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(exists, 0, "{table} was not rolled back");
        }
    }

    fn setup_populated_v5_db() -> Connection {
        let conn = Connection::open_in_memory().expect("open memory db");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("enable fk");
        conn.execute_batch(
            "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        )
        .expect("create _migrations");
        conn.execute_batch(V1_SCHEMA).expect("apply v1");
        conn.execute_batch(V2_SCHEMA).expect("apply v2");
        conn.execute_batch(V3_SCHEMA).expect("apply v3");
        conn.execute_batch(V4_SCHEMA).expect("apply v4");
        conn.execute_batch(V5_SCHEMA).expect("apply v5");
        conn.execute_batch(
            "INSERT INTO _migrations VALUES (1, 0);
             INSERT INTO _migrations VALUES (2, 0);
             INSERT INTO _migrations VALUES (3, 0);
             INSERT INTO _migrations VALUES (4, 0);
             INSERT INTO _migrations VALUES (5, 0);",
        )
        .expect("seed _migrations");
        conn.execute(
            "INSERT INTO books VALUES ('b1','终末停滞','[\"作者\"]','epub','/cover.jpg','/book1.epub','desktop_path',1024,99,'urn:uuid:1','available',NULL,10,20)",
            [],
        )
        .expect("seed book");
        conn.execute(
            "INSERT INTO reading_progress VALUES ('b1','epubcfi(/6/4!/4/2)',0.42,30)",
            [],
        )
        .expect("seed progress");
        conn.execute(
            "INSERT INTO notes (id,book_id,cfi_start,cfi_end,cfi_range,selected_text,content,color,created_at,updated_at)
             VALUES ('n1','b1','epubcfi(/6/4!/4/2)','epubcfi(/6/4!/4/4)','epubcfi(/6/4!/4/2,/1:0,/1:5)','选中原文','批注内容','#fef08a',40,50)",
            [],
        )
        .expect("seed note");
        conn.execute(
            "INSERT INTO source_cache_entries VALUES ('b1','/cache/b1','/book1.epub',1024,99,X'504B0304',1024,60)",
            [],
        )
        .expect("seed source cache");
        conn.execute("INSERT INTO series VALUES ('s1','系列一',10,10)", [])
            .expect("seed series");
        conn.execute("INSERT INTO book_series VALUES ('b1','s1','第一卷',1)", [])
            .expect("seed book_series");
        conn.execute("INSERT INTO tag_groups VALUES ('g1','分类',0,10,10)", [])
            .expect("seed tag_groups");
        conn.execute(
            "INSERT INTO tags VALUES ('t1','g1','科幻','#3b82f6',10,10)",
            [],
        )
        .expect("seed tags");
        conn.execute("INSERT INTO book_tags VALUES ('b1','t1')", [])
            .expect("seed book_tags");
        conn.execute(
            "INSERT INTO book_reading_settings (book_id,font_size_px,updated_at) VALUES ('b1',20,70)",
            [],
        )
        .expect("seed book_reading_settings");
        conn.execute(
            "INSERT INTO search_documents (book_id,spine_index,href,title,body,cfi)
             VALUES ('b1',0,'ch1.xhtml','序章','在静谧的星空中寻找黎明信号',NULL)",
            [],
        )
        .expect("seed search doc 0");
        let rowid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO search_documents_fts(rowid, title, body) VALUES (?1, '序章', '在静谧的星空中寻找黎明信号')",
            [rowid],
        )
        .expect("index v5 search doc 0 fts");
        conn.execute(
            "INSERT INTO search_documents (book_id,spine_index,href,title,body,cfi)
             VALUES ('b1',1,'ch2.xhtml','第二章','钟楼的回声与旧书页的墨香',NULL)",
            [],
        )
        .expect("seed search doc 1");
        let rowid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO search_documents_fts(rowid, title, body) VALUES (?1, '第二章', '钟楼的回声与旧书页的墨香')",
            [rowid],
        )
        .expect("index v5 search doc 1 fts");
        conn.execute(
            "INSERT INTO search_index_state VALUES ('b1','{\"size\":1024}','ready',2,2,NULL,80)",
            [],
        )
        .expect("seed search_index_state");
        conn.execute("INSERT INTO book_reading_state VALUES ('b1',30,90)", [])
            .expect("seed book_reading_state");
        conn.execute(
            "INSERT INTO reading_activity_sessions VALUES ('act1','b1','b1','终末停滞','[\"作者\"]','s1','系列一','第一卷','ended',100,200,2,200)",
            [],
        )
        .expect("seed reading_activity_sessions");
        conn.execute(
            "INSERT INTO reading_presence_segments VALUES ('seg1','act1','2026-12-01',480,100,200,200)",
            [],
        )
        .expect("seed reading_presence_segments");
        conn
    }

    #[test]
    fn test_v7_empty_and_idempotent_startup() {
        let conn = Connection::open_in_memory().expect("open memory db");
        run_migrations(&conn).expect("first migration");
        run_migrations(&conn).expect("idempotent second migration");

        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM _migrations", [], |row| row.get(0))
            .expect("query version");
        assert_eq!(version, 7);

        let fk_enabled: i64 = conn
            .query_row("PRAGMA foreign_keys;", [], |row| row.get(0))
            .expect("query fk");
        assert_eq!(fk_enabled, 1, "PRAGMA foreign_keys must remain ON after V6");

        for table in [
            "global_fixed_page_settings",
            "book_fixed_page_settings",
            "txt_book_metadata",
            "search_documents",
            "search_documents_fts",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |row| row.get(0),
                )
                .expect("check table");
            assert_eq!(exists, 1, "{table} missing after V6");
        }
    }

    #[test]
    fn test_v6_upgrade_preserves_all_10_book_child_tables_and_fts_parity() {
        let conn = setup_populated_v5_db();

        let pre_fts_ids: Vec<i64> = conn
            .prepare("SELECT rowid FROM search_documents_fts WHERE search_documents_fts MATCH '\"黎明信号\"' ORDER BY rowid")
            .expect("pre fts")
            .query_map([], |row| row.get(0))
            .expect("pre fts map")
            .collect::<Result<Vec<_>, _>>()
            .expect("pre fts collect");
        let pre_like_ids: Vec<i64> = conn
            .prepare("SELECT id FROM search_documents WHERE body LIKE '%钟楼%' ORDER BY id")
            .expect("pre like")
            .query_map([], |row| row.get(0))
            .expect("pre like map")
            .collect::<Result<Vec<_>, _>>()
            .expect("pre like collect");
        assert_eq!(pre_fts_ids.len(), 1);
        assert_eq!(pre_like_ids.len(), 1);

        run_migrations(&conn).expect("upgrade V5 -> V6");

        let fk_enabled: i64 = conn
            .query_row("PRAGMA foreign_keys;", [], |row| row.get(0))
            .expect("query fk");
        assert_eq!(fk_enabled, 1);

        // Verify ALL 10 child tables preserved with zero cascade loss
        for (table, expected) in [
            ("books", 1i64),
            ("reading_progress", 1),
            ("notes", 1),
            ("source_cache_entries", 1),
            ("book_series", 1),
            ("book_tags", 1),
            ("book_reading_settings", 1),
            ("search_documents", 2),
            ("search_index_state", 1),
            ("book_reading_state", 1),
            ("reading_activity_sessions", 1),
            ("reading_presence_segments", 1),
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .expect("count preserved rows");
            assert_eq!(count, expected, "V6 rebuild lost rows in {table}");
        }

        // Verify reading_activity_sessions.book_id was NOT nulled by books DROP
        let live_book_id: Option<String> = conn
            .query_row(
                "SELECT book_id FROM reading_activity_sessions WHERE id='act1'",
                [],
                |row| row.get(0),
            )
            .expect("check live book_id");
        assert_eq!(live_book_id.as_deref(), Some("b1"));

        // Verify EPUB reading_progress backfilled location_kind/version and kept CFI verbatim
        let (cfi, kind, loc_ver): (Option<String>, Option<String>, Option<i64>) = conn
            .query_row(
                "SELECT location_cfi, location_kind, location_version FROM reading_progress WHERE book_id='b1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("check backfilled progress");
        assert_eq!(cfi.as_deref(), Some("epubcfi(/6/4!/4/2)"));
        assert_eq!(kind.as_deref(), Some("epub_cfi"));
        assert_eq!(loc_ver, Some(1));

        // Verify notes preserved cfi_range and defaulted anchor_kind='epub_cfi'
        let (anchor_kind, cfi_range): (String, Option<String>) = conn
            .query_row(
                "SELECT anchor_kind, cfi_range FROM notes WHERE id='n1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("check rebuilt note");
        assert_eq!(anchor_kind, "epub_cfi");
        assert_eq!(cfi_range.as_deref(), Some("epubcfi(/6/4!/4/2,/1:0,/1:5)"));

        // Verify FTS5 trigram and LIKE parity + identical rowid alignment
        let post_fts_ids: Vec<i64> = conn
            .prepare("SELECT rowid FROM search_documents_fts WHERE search_documents_fts MATCH '\"黎明信号\"' ORDER BY rowid")
            .expect("post fts")
            .query_map([], |row| row.get(0))
            .expect("post fts map")
            .collect::<Result<Vec<_>, _>>()
            .expect("post fts collect");
        let post_like_ids: Vec<i64> = conn
            .prepare("SELECT id FROM search_documents WHERE body LIKE '%钟楼%' ORDER BY id")
            .expect("post like")
            .query_map([], |row| row.get(0))
            .expect("post like map")
            .collect::<Result<Vec<_>, _>>()
            .expect("post like collect");
        assert_eq!(post_fts_ids, pre_fts_ids);
        assert_eq!(post_like_ids, pre_like_ids);
    }

    #[test]
    fn test_v6_non_epub_rows_constraints_and_delete_cascade() {
        let conn = Connection::open_in_memory().expect("open memory db");
        run_migrations(&conn).expect("apply V1-V6");

        conn.execute(
            "INSERT INTO books VALUES ('txt1','长篇小说','[]','txt',NULL,'/novel.txt','desktop_path',4096,100,'txt-sha256:abc','available',NULL,10,20)",
            [],
        )
        .expect("insert txt book");
        conn.execute(
            "INSERT INTO txt_book_metadata VALUES ('txt1','auto','utf-8','sha256:abc:enc:utf-8',20)",
            [],
        )
        .expect("insert txt metadata");
        conn.execute(
            "INSERT INTO book_fixed_page_settings (book_id,fit_mode,updated_at) VALUES ('txt1','fit_width',20)",
            [],
        )
        .expect("insert fixed page override");

        // Non-EPUB search_documents row with spine_index=NULL, href=NULL
        conn.execute(
            "INSERT INTO search_documents (book_id,locator_kind,locator_key,locator_payload,spine_index,href,title,body,cfi)
             VALUES ('txt1','txt_segment','seg-0','{\"byte_start\":0,\"char_start\":0}',NULL,NULL,'第一章','繁星点点的夜空',NULL)",
            [],
        )
        .expect("insert txt_segment");
        let rowid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO search_documents_fts(rowid, title, body) VALUES (?1, '第一章', '繁星点点的夜空')",
            [rowid],
        )
        .expect("index txt_segment fts");

        let fts_hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM search_documents_fts WHERE search_documents_fts MATCH '\"繁星点点\"'",
                [],
                |row| row.get(0),
            )
            .expect("query txt fts");
        assert_eq!(fts_hits, 1);

        // Non-EPUB note with cfi_start=NULL, cfi_end=NULL
        conn.execute(
            "INSERT INTO notes (id,book_id,anchor_kind,anchor_payload,content_revision,cfi_start,cfi_end,cfi_range,selected_text,content,color,created_at,updated_at)
             VALUES ('nt1','txt1','txt_range','{\"char_start\":0,\"char_end\":4}','sha256:abc:enc:utf-8',NULL,NULL,NULL,'繁星点点','笔记','#fef08a',10,10)",
            [],
        )
        .expect("insert txt_range note");

        // Constraints must reject invalid epub_spine without spine_index/href
        assert!(conn
            .execute(
                "INSERT INTO search_documents (book_id,locator_kind,locator_key,locator_payload,spine_index,href,title,body,cfi)
                 VALUES ('txt1','epub_spine','bad','{}',NULL,NULL,'t','b',NULL)",
                [],
            )
            .is_err());
        // Duplicate (book_id, locator_kind, locator_key) rejected
        assert!(conn
            .execute(
                "INSERT INTO search_documents (book_id,locator_kind,locator_key,locator_payload,spine_index,href,title,body,cfi)
                 VALUES ('txt1','txt_segment','seg-0','{}',NULL,NULL,'t','b',NULL)",
                [],
            )
            .is_err());
        // epub_cfi note missing cfi_start rejected
        assert!(conn
            .execute(
                "INSERT INTO notes (id,book_id,anchor_kind,anchor_payload,content_revision,cfi_start,cfi_end,cfi_range,selected_text,content,color,created_at,updated_at)
                 VALUES ('bad1','txt1','epub_cfi',NULL,NULL,NULL,'end',NULL,'x','y','#112233',1,1)",
                [],
            )
            .is_err());

        // Cascade delete cleans up V6 tables + rebuilt notes/search_documents
        conn.execute("DELETE FROM books WHERE id='txt1'", [])
            .expect("delete txt book");
        for table in [
            "txt_book_metadata",
            "book_fixed_page_settings",
            "notes",
            "search_documents",
        ] {
            let remaining: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .expect("count after cascade");
            assert_eq!(remaining, 0, "{table} not cascade deleted");
        }
    }

    #[test]
    fn test_v6_failure_at_tail_rolls_back_all_objects_and_restores_fk_on() {
        let conn = setup_populated_v5_db();
        conn.execute_batch(
            "CREATE TRIGGER fail_v6_migration BEFORE INSERT ON _migrations
             WHEN NEW.version = 6
             BEGIN SELECT RAISE(ABORT, 'forced v6 tail failure'); END;",
        )
        .expect("create fail trigger");

        assert!(run_migrations(&conn).is_err());

        let fk_enabled: i64 = conn
            .query_row("PRAGMA foreign_keys;", [], |row| row.get(0))
            .expect("query fk after failure");
        assert_eq!(
            fk_enabled, 1,
            "PRAGMA foreign_keys must be restored ON after V6 rollback"
        );

        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM _migrations", [], |row| row.get(0))
            .expect("query max version");
        assert_eq!(version, 5);

        for rolled_back in [
            "global_fixed_page_settings",
            "book_fixed_page_settings",
            "txt_book_metadata",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [rolled_back],
                    |row| row.get(0),
                )
                .expect("check rolled back table");
            assert_eq!(exists, 0, "{rolled_back} was not rolled back");
        }

        // Original V5 books, notes, search_documents & FTS remain fully intact and readable
        let fts_hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM search_documents_fts WHERE search_documents_fts MATCH '\"黎明信号\"'",
                [],
                |row| row.get(0),
            )
            .expect("v5 fts still readable after v6 rollback");
        assert_eq!(fts_hits, 1);
    }

    #[test]
    fn test_published_migrations_v1_through_v7_are_immutable() {
        let sha256_lf = |sql: &str| {
            let normalized = sql.replace("\r\n", "\n");
            let mut hasher = crate::formats::txt::sha256::Sha256::new();
            hasher.update(normalized.as_bytes());
            hasher
                .finalize()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        let frozen = [
            (
                "V1_SCHEMA",
                V1_SCHEMA,
                "c0b81cb07fea9256d0b66930dbacf00cb35722e1239c1361ae2a8f366d0df048",
            ),
            (
                "V2_SCHEMA",
                V2_SCHEMA,
                "18c9d005983e9fc36fb6817f1cfa19fe8dfc5014d22479d3576e78c2a0de402a",
            ),
            (
                "V3_SCHEMA",
                V3_SCHEMA,
                "95123fec78d6151e9111ad8eb4ae5014f4293bcc23d234f7f29ff1ed9410c4fc",
            ),
            (
                "V4_SCHEMA",
                V4_SCHEMA,
                "a7a9cd69cafeec42b50c5aec4be36c9816e37834cba16f4b80f4b7ef78f63368",
            ),
            (
                "V5_SCHEMA",
                V5_SCHEMA,
                "44ebf62e812404c8ac1a2d4dfb9e55272f6525297a63f78457a8a4e1fcd8cee8",
            ),
            (
                "V6_SCHEMA",
                V6_SCHEMA,
                "ec58aed5b12e6888293ef887878e3c57450e681f104cbcb65bf22c5892679f6e",
            ),
            (
                "V7_SCHEMA",
                V7_SCHEMA,
                "bb53090c99b5557d4d423fe0c441bbe9e9f01202ee4ea8927f9a5011896b6b48",
            ),
        ];
        for (name, sql, expected) in frozen {
            assert_eq!(
                sha256_lf(sql),
                expected,
                "Published migration {name} was modified; schema migrations are append-only — add V8 instead."
            );
        }
    }

    /// A database exactly at V6: V5 fixture upgraded by the published V6 text.
    fn setup_v6_db() -> Connection {
        let conn = setup_populated_v5_db();
        conn.execute_batch("PRAGMA foreign_keys = OFF;")
            .expect("disable fk for the V6 rebuild");
        conn.execute_batch(V6_SCHEMA).expect("apply V6 schema");
        conn.execute(
            "INSERT INTO _migrations (version, applied_at) VALUES (6, 0)",
            [],
        )
        .expect("record V6");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("re-enable fk");
        conn
    }

    fn insert_v6_book(conn: &Connection, id: &str, format: &str) {
        conn.execute(
            "INSERT INTO books (id,title,authors_json,format,cover_cache_path,source_locator,source_kind,file_size_bytes,last_modified_ts,package_identifier,status,status_detail,added_at,updated_at)
             VALUES (?1,'Title','[]',?2,NULL,?3,'desktop_path',1024,2,NULL,'available',NULL,3,4)",
            rusqlite::params![id, format, format!("/source/{id}")],
        )
        .expect("insert book");
    }

    #[test]
    fn test_v7_backfills_legacy_epub_positions_and_leaves_other_rows_alone() {
        let conn = setup_v6_db();
        insert_v6_book(&conn, "b2", "txt");
        insert_v6_book(&conn, "b3", "epub");
        insert_v6_book(&conn, "b4", "epub");
        conn.execute(
            r#"INSERT INTO reading_progress (book_id, location_cfi, location_kind, location_version, location_payload, content_revision, progression, updated_at)
               VALUES ('b2', NULL, 'txt_anchor', 1, '{"byte_offset":1}', 'sha256:x:enc:utf-8', 0.2, 40)"#,
            [],
        )
        .expect("seed txt progress");
        conn.execute(
            "INSERT INTO reading_progress (book_id, location_cfi, location_kind, location_version, location_payload, content_revision, progression, updated_at)
             VALUES ('b3', 'epubcfi(/6/8)', 'epub_cfi', 1, 'epubcfi(/6/9)', NULL, 0.3, 41)",
            [],
        )
        .expect("seed progress that already has a payload");
        conn.execute(
            "INSERT INTO reading_progress (book_id, location_cfi, progression, updated_at)
             VALUES ('b4', 'epubcfi(/6/10)', 0.4, 42)",
            [],
        )
        .expect("seed unlabelled legacy progress");

        run_migrations(&conn).expect("apply V7");

        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM _migrations", [], |row| row.get(0))
            .expect("query version");
        assert_eq!(version, 7);

        // The historical EPUB position is readable through the single locator,
        // and the legacy column still holds exactly what it held before.
        let (kind, payload_version, payload, legacy): (
            Option<String>,
            Option<i64>,
            Option<String>,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT location_kind, location_version, location_payload, location_cfi
                 FROM reading_progress WHERE book_id='b1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("read b1");
        assert_eq!(kind.as_deref(), Some("epub_cfi"));
        assert_eq!(payload_version, Some(1));
        assert_eq!(payload.as_deref(), Some("epubcfi(/6/4!/4/2)"));
        assert_eq!(legacy.as_deref(), Some("epubcfi(/6/4!/4/2)"));

        let read_back = crate::db::repository::get_reading_progress(&conn, "b1")
            .expect("repository read")
            .expect("row");
        assert_eq!(read_back.location_kind.as_deref(), Some("epub_cfi"));
        assert_eq!(
            read_back.location_payload.as_deref(),
            Some("epubcfi(/6/4!/4/2)")
        );

        // A TXT position is not an EPUB position: nothing about it changes.
        let (txt_kind, txt_payload, txt_legacy): (Option<String>, Option<String>, Option<String>) =
            conn.query_row(
                "SELECT location_kind, location_payload, location_cfi
                 FROM reading_progress WHERE book_id='b2'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("read b2");
        assert_eq!(txt_kind.as_deref(), Some("txt_anchor"));
        assert_eq!(txt_payload.as_deref(), Some(r#"{"byte_offset":1}"#));
        assert_eq!(txt_legacy, None);

        // A row that already carries a payload is never overwritten by the CFI.
        let existing_payload: Option<String> = conn
            .query_row(
                "SELECT location_payload FROM reading_progress WHERE book_id='b3'",
                [],
                |row| row.get(0),
            )
            .expect("read b3");
        assert_eq!(existing_payload.as_deref(), Some("epubcfi(/6/9)"));

        // An unlabelled legacy row is labelled and backfilled.
        let (b4_kind, b4_version, b4_payload): (Option<String>, Option<i64>, Option<String>) = conn
            .query_row(
                "SELECT location_kind, location_version, location_payload
                     FROM reading_progress WHERE book_id='b4'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("read b4");
        assert_eq!(b4_kind.as_deref(), Some("epub_cfi"));
        assert_eq!(b4_version, Some(1));
        assert_eq!(b4_payload.as_deref(), Some("epubcfi(/6/10)"));

        // V7 is data-only: the schema, including the legacy column, is unchanged.
        let columns: Vec<String> = conn
            .prepare("PRAGMA table_info(reading_progress)")
            .expect("prepare table_info")
            .query_map([], |row| row.get::<_, String>(1))
            .expect("query table_info")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect columns");
        assert!(
            columns.iter().any(|name| name == "location_cfi"),
            "the legacy column must survive the migration"
        );
    }

    #[test]
    fn test_v7_failure_rolls_back_the_backfill_and_a_retry_still_upgrades() {
        let conn = setup_v6_db();
        conn.execute_batch(
            "CREATE TRIGGER fail_v7_migration BEFORE INSERT ON _migrations
             WHEN NEW.version = 7
             BEGIN SELECT RAISE(ABORT, 'forced v7 tail failure'); END;",
        )
        .expect("create fail trigger");

        assert!(run_migrations(&conn).is_err());

        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM _migrations", [], |row| row.get(0))
            .expect("query version");
        assert_eq!(version, 6);

        let payload: Option<String> = conn
            .query_row(
                "SELECT location_payload FROM reading_progress WHERE book_id='b1'",
                [],
                |row| row.get(0),
            )
            .expect("read payload");
        assert_eq!(
            payload, None,
            "the backfill must roll back together with the version row"
        );

        let legacy: Option<String> = conn
            .query_row(
                "SELECT location_cfi FROM reading_progress WHERE book_id='b1'",
                [],
                |row| row.get(0),
            )
            .expect("read legacy");
        assert_eq!(legacy.as_deref(), Some("epubcfi(/6/4!/4/2)"));

        conn.execute_batch("DROP TRIGGER fail_v7_migration;")
            .expect("drop fail trigger");
        run_migrations(&conn).expect("retry after the failure");

        let retried: Option<String> = conn
            .query_row(
                "SELECT location_payload FROM reading_progress WHERE book_id='b1'",
                [],
                |row| row.get(0),
            )
            .expect("read payload after retry");
        assert_eq!(
            retried.as_deref(),
            Some("epubcfi(/6/4!/4/2)"),
            "a failed upgrade must not cost the historical position"
        );
    }
}
