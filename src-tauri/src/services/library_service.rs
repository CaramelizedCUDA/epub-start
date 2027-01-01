use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use rusqlite::Connection;
use tauri::{AppHandle, Runtime};

use crate::db::models::{
    Book, BookFormat, BookStatus, BookSummary, FormatCapabilities, OpenBookResult, ReadingProgress,
    SelectedSource, SourceKind, TxtBookEncodingState,
};
use crate::db::repository;
use crate::formats::txt::{
    format_content_revision, inspect_txt_stream, is_valid_txt_override, resolve_effective_encoding,
};
use crate::formats::FormatMetadata;
use crate::platform;
use crate::source::{ReadSeek, SourceManager};

use super::{parse_book_metadata, CoverCache};

type ImportLockRegistry = Mutex<HashMap<String, Weak<Mutex<()>>>>;

static IMPORT_LOCKS: OnceLock<ImportLockRegistry> = OnceLock::new();

/// Serializes imports of one source locator so concurrent calls see the book
/// stored by the previous call instead of racing on the UNIQUE locator row and
/// its cover candidates.
fn import_lock_for(source_locator: &str) -> Arc<Mutex<()>> {
    let registry = IMPORT_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut locks = match registry.lock() {
        Ok(guards) => guards,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(existing) = locks.get(source_locator).and_then(Weak::upgrade) {
        return existing;
    }
    locks.retain(|_, weak| weak.strong_count() > 0);
    let lock = Arc::new(Mutex::new(()));
    locks.insert(source_locator.to_string(), Arc::downgrade(&lock));
    lock
}

pub fn import_book<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    cover_cache: &CoverCache,
    source_manager: &SourceManager,
    source: SelectedSource,
) -> Result<Book, String> {
    let source_lock = import_lock_for(&source.source_locator);
    let _source_guard = source_lock
        .lock()
        .map_err(|_| "INTERNAL_ERROR: import lock poisoned".to_string())?;
    platform::validate_selected_source(&source)?;
    platform::validate_epub_source(app, &source.source_locator)?;
    let exact_existing = {
        let conn = lock_db(db)?;
        repository::find_book_by_source_locator(&conn, &source.source_locator)
            .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
    };

    let now = unix_epoch_millis();
    let probe_id = exact_existing
        .as_ref()
        .map(|book| book.id.clone())
        .unwrap_or_else(|| format!("{}-import", uuid::Uuid::new_v4()));
    eprintln!("[EPUB-IMPORT] import_book: acquire start (probe={probe_id})");
    let (lease, fingerprint) = source_manager.acquire(app, &probe_id, &source.source_locator)?;
    eprintln!("[EPUB-IMPORT] import_book: acquire done, parse metadata start");

    let inspected = parse_book_metadata(&BookFormat::Epub, lease.open_reader()?, None);
    eprintln!(
        "[EPUB-IMPORT] import_book: parse done ok={}",
        inspected.is_ok()
    );
    let existing = if exact_existing.is_some() {
        exact_existing
    } else if let Ok(metadata) = &inspected {
        let recoverable = {
            let conn = lock_db(db)?;
            repository::list_recoverable_books(&conn)
                .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
        };
        match unique_recoverable_match(recoverable, &fingerprint, &metadata.package_identifier) {
            Err(error) => {
                drop(lease);
                source_manager.invalidate(&probe_id);
                let _ = platform::release_source_permission(app, &source.source_locator);
                return Err(error);
            }
            Ok(Some(book)) => Some(book),
            Ok(None) => None,
        }
    } else {
        None
    };

    let book_id = existing
        .as_ref()
        .map(|book| book.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let old_cover = existing
        .as_ref()
        .and_then(|book| book.cover_cache_path.clone());
    let parsed = match parse_import_metadata(
        lease.open_reader()?,
        &source.source_locator,
        cover_cache.directory(),
        &book_id,
    ) {
        Ok(parsed) => parsed,
        Err(error) => {
            drop(lease);
            source_manager.invalidate(&probe_id);
            return Err(error);
        }
    };
    let candidate_cover = parsed.cover_cache_path.clone();
    if let Some(candidate_path) = candidate_cover.as_deref() {
        if let Err(error) = cover_cache.admit_candidate(
            Path::new(candidate_path),
            old_cover.as_deref().map(Path::new),
        ) {
            let _ = cover_cache.discard_candidate(
                Path::new(candidate_path),
                old_cover.as_deref().map(Path::new),
            );
            drop(lease);
            source_manager.invalidate(&probe_id);
            return Err(error);
        }
    }

    let old_locator = existing.as_ref().map(|book| book.source_locator.clone());
    let book = merge_imported_book(existing, book_id, source, &fingerprint, parsed, now);

    let persist_result = (|| -> Result<(), String> {
        let conn = lock_db(db)?;
        if repository::find_book_by_id(&conn, &book.id)
            .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
            .is_some()
        {
            repository::update_book_by_id(&conn, &book)
                .map_err(|_| "INTERNAL_ERROR: db update failed".to_string())?;
        } else {
            repository::insert_book(&conn, &book)
                .map_err(|_| "INTERNAL_ERROR: db insert failed".to_string())?;
        }
        Ok(())
    })();
    if let Err(error) = persist_result {
        if let Some(candidate_path) = candidate_cover.as_deref() {
            let _ = cover_cache.discard_candidate(
                Path::new(candidate_path),
                old_cover.as_deref().map(Path::new),
            );
        }
        drop(lease);
        source_manager.invalidate(&probe_id);
        return Err(error);
    }
    drop(lease);

    if probe_id != book.id {
        source_manager.invalidate(&book.id);
        let _ = source_manager.acquire(app, &book.id, &book.source_locator);
        source_manager.invalidate(&probe_id);
    }
    if let Some(locator) = old_locator.filter(|locator| locator != &book.source_locator) {
        let _ = platform::release_source_permission(app, &locator);
    }
    let _ =
        cover_cache.remove_replaced_cover(old_cover.as_deref(), book.cover_cache_path.as_deref());

    Ok(book)
}

pub fn open_book<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    source_manager: &SourceManager,
    book_id: &str,
) -> Result<OpenBookResult, String> {
    let mut book = {
        let conn = lock_db(db)?;
        repository::find_book_by_id(&conn, book_id)
            .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
            .ok_or_else(|| format!("BOOK_NOT_FOUND: no book with id {book_id}"))?
    };

    // Ensure format handler is unlocked before proceeding
    crate::formats::active_format(&book.format)?;

    if matches!(
        book.source_kind,
        SourceKind::DesktopPath | SourceKind::AndroidContentUri
    ) {
        let source_check = if matches!(book.format, BookFormat::Cbz)
            && crate::formats::cbz::is_comic_folder_locator(&book.source_locator)
        {
            if platform::is_android_tree_uri(&book.source_locator) {
                validate_android_comic_tree(app, &book.source_locator)
            } else if std::path::Path::new(&book.source_locator).is_dir() {
                Ok(())
            } else {
                Err("BOOK_SOURCE_UNAVAILABLE: file not found".to_string())
            }
        } else {
            platform::validate_source_file(app, &book.source_locator).map(|_| ())
        };
        if let Err(error) = source_check {
            book.status = BookStatus::Missing;
            book.status_detail = Some(error.clone());
            book.updated_at = unix_epoch_millis();
            let conn = lock_db(db)?;
            repository::update_book_by_source(&conn, &book)
                .map_err(|_| "INTERNAL_ERROR: db update failed".to_string())?;
            return Err(error);
        }
    }

    let txt_encoding = if matches!(book.format, BookFormat::Txt) {
        Some(refresh_txt_encoding_state(app, db, source_manager, &book)?)
    } else {
        None
    };

    let capabilities = FormatCapabilities::for_format(&book.format);
    Ok(OpenBookResult {
        epub_root_url: platform::epub_root_url(&book.id),
        capabilities,
        txt_encoding,
        book,
    })
}

fn refresh_txt_encoding_state<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    source_manager: &SourceManager,
    book: &Book,
) -> Result<TxtBookEncodingState, String> {
    let existing = {
        let conn = lock_db(db)?;
        repository::get_txt_book_metadata(&conn, &book.id)
            .map_err(|_| "INTERNAL_ERROR: txt metadata query failed".to_string())?
    };
    let encoding_override = existing
        .as_ref()
        .map(|m| m.encoding_override.clone())
        .unwrap_or_else(|| "auto".to_string());

    let (lease, _) = source_manager.acquire(app, &book.id, &book.source_locator)?;
    let mut reader = lease.open_reader()?;
    let inspected = inspect_txt_stream(reader.as_mut())?;
    drop(reader);
    drop(lease);

    let effective_encoding =
        resolve_effective_encoding(&encoding_override, &inspected.detected_encoding).to_string();
    let content_revision = format_content_revision(&inspected.sha256_hex, &effective_encoding);
    let now = unix_epoch_millis();

    let needs_update = existing
        .as_ref()
        .map(|m| {
            m.detected_encoding != inspected.detected_encoding
                || m.content_revision != content_revision
        })
        .unwrap_or(true);

    if needs_update {
        let conn = lock_db(db)?;
        repository::upsert_txt_book_metadata(
            &conn,
            &book.id,
            &encoding_override,
            &inspected.detected_encoding,
            &content_revision,
            now,
        )
        .map_err(|_| "INTERNAL_ERROR: failed to update txt metadata".to_string())?;
    }

    Ok(TxtBookEncodingState {
        book_id: book.id.clone(),
        encoding_override,
        detected_encoding: inspected.detected_encoding,
        effective_encoding,
        content_revision,
        updated_at: existing
            .as_ref()
            .filter(|_| !needs_update)
            .map(|m| m.updated_at)
            .unwrap_or(now),
    })
}

pub fn set_txt_book_encoding<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    source_manager: &SourceManager,
    book_id: &str,
    encoding_override: &str,
) -> Result<TxtBookEncodingState, String> {
    if !is_valid_txt_override(encoding_override) {
        return Err(format!(
            "VALIDATION_ERROR: unsupported TXT encoding override '{encoding_override}'"
        ));
    }
    let book = {
        let conn = lock_db(db)?;
        repository::find_book_by_id(&conn, book_id)
            .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
            .ok_or_else(|| format!("BOOK_NOT_FOUND: no book with id {book_id}"))?
    };
    if !matches!(book.format, BookFormat::Txt) {
        return Err(
            "FORMAT_NOT_SUPPORTED: encoding override is only supported for TXT books".into(),
        );
    }

    let (lease, _) = source_manager.acquire(app, &book.id, &book.source_locator)?;
    let mut reader = lease.open_reader()?;
    let inspected = inspect_txt_stream(reader.as_mut())?;
    drop(reader);
    drop(lease);

    let effective_encoding =
        resolve_effective_encoding(encoding_override, &inspected.detected_encoding).to_string();
    let content_revision = format_content_revision(&inspected.sha256_hex, &effective_encoding);
    let now = unix_epoch_millis();

    let conn = lock_db(db)?;
    repository::upsert_txt_book_metadata(
        &conn,
        &book.id,
        encoding_override,
        &inspected.detected_encoding,
        &content_revision,
        now,
    )
    .map_err(|_| "INTERNAL_ERROR: failed to save txt encoding override".to_string())?;

    Ok(TxtBookEncodingState {
        book_id: book.id,
        encoding_override: encoding_override.to_string(),
        detected_encoding: inspected.detected_encoding,
        effective_encoding,
        content_revision,
        updated_at: now,
    })
}

pub fn relocate_book<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    source_manager: &SourceManager,
    book_id: &str,
    source: SelectedSource,
) -> Result<Book, String> {
    platform::validate_selected_source(&source)?;
    if crate::formats::cbz::is_comic_folder_locator(&source.source_locator) {
        return relocate_comic_folder(app, db, source_manager, book_id, source);
    }
    let (old_book, candidate_already_in_use) = {
        let conn = lock_db(db)?;
        let old_book = repository::find_book_by_id(&conn, book_id)
            .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
            .ok_or_else(|| format!("BOOK_NOT_FOUND: no book with id {book_id}"))?;
        let candidate_already_in_use =
            repository::find_book_by_source_locator(&conn, &source.source_locator)
                .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
                .is_some();
        (old_book, candidate_already_in_use)
    };

    let candidate_cache_id = format!("{book_id}-relocate");
    let (candidate_lease, candidate_fingerprint) =
        source_manager.acquire(app, &candidate_cache_id, &source.source_locator)?;
    let candidate_metadata =
        match parse_book_metadata(&old_book.format, candidate_lease.open_reader()?, None) {
            Ok(metadata) => metadata,
            Err(_) => {
                drop(candidate_lease);
                source_manager.invalidate(&candidate_cache_id);
                return Err("BOOK_PARSE_FAILED: relocation candidate cannot be parsed".to_string());
            }
        };
    drop(candidate_lease);

    if !relocation_matches(
        &old_book,
        &candidate_fingerprint,
        &candidate_metadata.package_identifier,
    ) {
        source_manager.invalidate(&candidate_cache_id);
        release_rejected_candidate(
            app,
            &old_book.source_locator,
            &source.source_locator,
            candidate_already_in_use,
        );
        return Err(
            "BOOK_RELOCATION_MISMATCH: candidate does not match the stored EPUB fingerprint"
                .to_string(),
        );
    }

    let old_locator = old_book.source_locator.clone();
    let mut updated = old_book;
    updated.source_locator = source.source_locator.clone();
    updated.source_kind = source.source_kind;
    updated.file_size_bytes = candidate_fingerprint.file_size_bytes;
    updated.last_modified_ts = candidate_fingerprint.last_modified_ts;
    updated.package_identifier = candidate_metadata.package_identifier;
    updated.status = BookStatus::Available;
    updated.status_detail = None;
    updated.updated_at = unix_epoch_millis();

    let update_result = {
        let conn = lock_db(db)?;
        repository::update_book_by_id(&conn, &updated)
    };
    if let Err(_) = update_result {
        source_manager.invalidate(&candidate_cache_id);
        release_rejected_candidate(
            app,
            &old_locator,
            &source.source_locator,
            candidate_already_in_use,
        );
        return Err("INTERNAL_ERROR: db update failed".to_string());
    }

    source_manager.invalidate(book_id);
    let _ = source_manager.acquire(app, book_id, &source.source_locator);
    source_manager.invalidate(&candidate_cache_id);
    if old_locator != source.source_locator {
        let _ = platform::release_source_permission(app, &old_locator);
    }
    Ok(updated)
}

pub fn delete_book<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    cover_cache: &CoverCache,
    source_manager: &SourceManager,
    book_id: &str,
) -> Result<String, String> {
    let (source_locator, cover_path) = {
        let conn = lock_db(db)?;
        repository::delete_book(&conn, book_id).map_err(|error| match error {
            rusqlite::Error::QueryReturnedNoRows => {
                format!("BOOK_NOT_FOUND: no book with id {book_id}")
            }
            _ => "INTERNAL_ERROR: db delete failed".to_string(),
        })?
    };

    source_manager.invalidate(book_id);
    if let Some(path) = cover_path {
        let _ = cover_cache.remove_stored_cover(&path);
    }
    let _ = platform::release_source_permission(app, &source_locator);
    Ok(book_id.to_string())
}

struct ParsedImportMetadata {
    title: String,
    authors: Vec<String>,
    package_identifier: Option<String>,
    cover_cache_path: Option<String>,
    status: BookStatus,
    status_detail: Option<String>,
}

fn merge_imported_book(
    existing: Option<Book>,
    book_id: String,
    source: SelectedSource,
    fingerprint: &crate::source::SourceFingerprint,
    parsed: ParsedImportMetadata,
    now: i64,
) -> Book {
    let mut book = existing.unwrap_or(Book {
        id: book_id,
        title: String::new(),
        authors: Vec::new(),
        format: BookFormat::Epub,
        cover_cache_path: None,
        source_locator: source.source_locator.clone(),
        source_kind: source.source_kind.clone(),
        file_size_bytes: fingerprint.file_size_bytes,
        last_modified_ts: fingerprint.last_modified_ts,
        package_identifier: None,
        status: BookStatus::Available,
        status_detail: None,
        added_at: now,
        updated_at: now,
    });

    book.title = parsed.title;
    book.authors = parsed.authors;
    book.source_locator = source.source_locator;
    book.source_kind = source.source_kind;
    book.file_size_bytes = fingerprint.file_size_bytes;
    book.last_modified_ts = fingerprint.last_modified_ts;
    book.package_identifier = parsed.package_identifier;
    book.cover_cache_path = parsed.cover_cache_path;
    book.status = parsed.status;
    book.status_detail = parsed.status_detail;
    book.updated_at = now;
    book
}

fn parse_import_metadata(
    reader: Box<dyn ReadSeek>,
    source_locator: &str,
    cover_cache_dir: &Path,
    book_id: &str,
) -> Result<ParsedImportMetadata, String> {
    finish_import_metadata(
        parse_book_metadata(&BookFormat::Epub, reader, Some((cover_cache_dir, book_id))),
        source_locator,
    )
}

fn finish_import_metadata(
    result: Result<FormatMetadata, String>,
    source_locator: &str,
) -> Result<ParsedImportMetadata, String> {
    match result {
        Ok(metadata) => Ok(ParsedImportMetadata {
            title: if metadata.title.is_empty() {
                fallback_title(source_locator)
            } else {
                metadata.title
            },
            authors: metadata.authors,
            package_identifier: metadata.package_identifier,
            cover_cache_path: metadata.cover_cache_path,
            status: BookStatus::Available,
            status_detail: None,
        }),
        Err(error) if error.starts_with("BOOK_RESOURCE_LIMIT_EXCEEDED:") => Err(error),
        Err(error) => Ok(ParsedImportMetadata {
            title: fallback_title(source_locator),
            authors: Vec::new(),
            package_identifier: None,
            cover_cache_path: None,
            status: BookStatus::Error,
            status_detail: Some(error),
        }),
    }
}

pub(crate) fn relocation_fingerprint_matches(
    old_book: &Book,
    candidate: &crate::source::SourceFingerprint,
    candidate_package_identifier: &Option<String>,
) -> bool {
    relocation_matches(old_book, candidate, candidate_package_identifier)
}

fn relocation_matches(
    old_book: &Book,
    candidate: &crate::source::SourceFingerprint,
    candidate_package_identifier: &Option<String>,
) -> bool {
    let has_complete_fingerprint = old_book.file_size_bytes > 0
        && old_book.last_modified_ts > 0
        && candidate.file_size_bytes > 0
        && candidate.last_modified_ts > 0;
    if has_complete_fingerprint {
        return old_book.file_size_bytes == candidate.file_size_bytes
            && old_book.last_modified_ts == candidate.last_modified_ts;
    }

    old_book
        .package_identifier
        .as_deref()
        .filter(|identifier| !identifier.is_empty())
        .zip(
            candidate_package_identifier
                .as_deref()
                .filter(|identifier| !identifier.is_empty()),
        )
        .map(|(old, candidate)| old == candidate)
        .unwrap_or(false)
}

fn unique_recoverable_match(
    candidates: Vec<Book>,
    fingerprint: &crate::source::SourceFingerprint,
    package_identifier: &Option<String>,
) -> Result<Option<Book>, String> {
    let mut matches = candidates
        .into_iter()
        .filter(|book| relocation_matches(book, fingerprint, package_identifier));
    let first = matches.next();
    if first.is_some() && matches.next().is_some() {
        return Err(
            "VALIDATION_ERROR: selected EPUB matches multiple missing books; use each book's relocate action"
                .to_string(),
        );
    }
    Ok(first)
}

fn release_rejected_candidate<R: Runtime>(
    app: &AppHandle<R>,
    old_locator: &str,
    candidate_locator: &str,
    candidate_already_in_use: bool,
) {
    if candidate_locator != old_locator && !candidate_already_in_use {
        let _ = platform::release_source_permission(app, candidate_locator);
    }
}

fn validate_android_comic_tree<R: Runtime>(
    app: &AppHandle<R>,
    locator: &str,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        platform::validate_comic_tree(app, locator).map(|_| ())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, locator);
        Err("BOOK_SOURCE_UNAVAILABLE: comic folder is unavailable".into())
    }
}

fn relocate_comic_folder<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    source_manager: &SourceManager,
    book_id: &str,
    source: SelectedSource,
) -> Result<Book, String> {
    let (old_book, candidate_already_in_use) = {
        let conn = lock_db(db)?;
        let old_book = repository::find_book_by_id(&conn, book_id)
            .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
            .ok_or_else(|| format!("BOOK_NOT_FOUND: no book with id {book_id}"))?;
        let candidate_already_in_use =
            repository::find_book_by_source_locator(&conn, &source.source_locator)
                .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
                .is_some();
        (old_book, candidate_already_in_use)
    };
    if !matches!(old_book.format, BookFormat::Cbz) {
        release_rejected_candidate(
            app,
            &old_book.source_locator,
            &source.source_locator,
            candidate_already_in_use,
        );
        return Err(
            "BOOK_RELOCATION_MISMATCH: candidate does not match the stored comic".to_string(),
        );
    }
    let (fingerprint, package_id) =
        super::comic_service::folder_fingerprint(app, &source.source_locator)?;
    let same_revision = old_book
        .package_identifier
        .as_deref()
        .is_some_and(|old| package_id.as_deref() == Some(old) && old.starts_with("cbz:"));
    if !same_revision && !relocation_matches(&old_book, &fingerprint, &package_id) {
        release_rejected_candidate(
            app,
            &old_book.source_locator,
            &source.source_locator,
            candidate_already_in_use,
        );
        return Err(
            "BOOK_RELOCATION_MISMATCH: candidate does not match the stored comic".to_string(),
        );
    }
    let old_locator = old_book.source_locator.clone();
    let mut updated = old_book;
    updated.source_locator = source.source_locator.clone();
    updated.source_kind = source.source_kind;
    updated.file_size_bytes = fingerprint.file_size_bytes;
    updated.last_modified_ts = fingerprint.last_modified_ts;
    updated.package_identifier = package_id;
    updated.status = BookStatus::Available;
    updated.status_detail = None;
    updated.updated_at = unix_epoch_millis();
    {
        let conn = lock_db(db)?;
        repository::update_book_by_id(&conn, &updated)
            .map_err(|_| "INTERNAL_ERROR: db update failed".to_string())?;
    }
    source_manager.invalidate(book_id);
    if old_locator != source.source_locator {
        let _ = platform::release_source_permission(app, &old_locator);
    }
    Ok(updated)
}

fn fallback_title(source_locator: &str) -> String {
    Path::new(source_locator)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.is_empty())
        .unwrap_or("Unknown Book")
        .to_string()
}

/// Returns every book in the library ordered by most recently updated.
/// Source-locator fields are excluded from the response for privacy.
pub fn list_books(db: &Mutex<Connection>) -> Result<Vec<BookSummary>, String> {
    let conn = lock_db(db)?;
    repository::list_all_books(&conn)
        .map(|books| books.into_iter().map(BookSummary::from).collect())
        .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())
}

/// Returns the saved reading progress for the given book, or `None`
/// (JSON `null`) if no progress has been recorded yet.
pub fn get_reading_progress(
    db: &Mutex<Connection>,
    book_id: &str,
) -> Result<Option<ReadingProgress>, String> {
    let conn = lock_db(db)?;
    repository::get_reading_progress(&conn, book_id)
        .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())
}

/// Persists the current reading position with upsert semantics.
///
/// `location_cfi` must be a non-empty EPUB CFI string within the
/// character limit, `progression` must be in the range [0.0, 1.0],
/// and the target book must be an EPUB. Re-queries the row after the
/// upsert so callers receive canonical stored values.
pub fn save_reading_progress(
    db: &Mutex<Connection>,
    book_id: String,
    location_cfi: String,
    progression: f64,
) -> Result<ReadingProgress, String> {
    if !(0.0..=1.0).contains(&progression) {
        return Err(format!(
            "VALIDATION_ERROR: progression must be between 0.0 and 1.0, got {}",
            progression
        ));
    }
    let location_cfi = location_cfi.trim().to_string();
    if location_cfi.is_empty() || location_cfi.chars().count() > MAX_CFI_CHARS {
        return Err("VALIDATION_ERROR: invalid epub_cfi location".into());
    }

    let conn = lock_db(db)?;
    let book = repository::find_book_by_id(&conn, &book_id)
        .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
        .ok_or_else(|| format!("BOOK_NOT_FOUND: no book with id {book_id}"))?;
    if !matches!(book.format, BookFormat::Epub) {
        return Err("VALIDATION_ERROR: epub_cfi location requires an EPUB book".into());
    }

    let progress = ReadingProgress {
        book_id,
        location_cfi: Some(location_cfi),
        location_kind: Some("epub_cfi".to_string()),
        location_version: Some(1),
        location_payload: None,
        content_revision: None,
        progression: Some(progression),
        updated_at: unix_epoch_millis(),
    };

    repository::upsert_reading_progress_and_state(&conn, &progress)
        .map_err(|_| "INTERNAL_ERROR: db upsert failed".to_string())?;

    repository::get_reading_progress(&conn, &progress.book_id)
        .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
        .ok_or_else(|| "INTERNAL_ERROR: progress was just saved but not found".to_string())
}

const MAX_LOCATION_PAYLOAD_BYTES: usize = 8_192;
const MAX_CFI_CHARS: usize = 4_096;

#[derive(serde::Deserialize)]
struct FixedPagePayloadV1 {
    page_index: u32,
    page_key: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    entry_crc32: Option<u32>,
    #[serde(default)]
    #[allow(dead_code)]
    zoom: Option<f64>,
    #[serde(default)]
    #[allow(dead_code)]
    viewport_x: Option<f64>,
    #[serde(default)]
    #[allow(dead_code)]
    viewport_y: Option<f64>,
}

#[derive(serde::Deserialize)]
struct TxtAnchorPayloadV1 {
    byte_offset: u64,
    char_offset: u64,
    #[allow(dead_code)]
    chapter_index: Option<u32>,
    encoding: String,
    prefix_snippet: String,
    suffix_snippet: String,
    snippet_hash: String,
}

/// Typed multi-format reading position persistence (ADR-0002 §2.1).
pub fn save_reading_location(
    db: &Mutex<Connection>,
    book_id: String,
    location_kind: String,
    location_version: i64,
    location_payload: String,
    content_revision: Option<String>,
    progression: f64,
) -> Result<ReadingProgress, String> {
    if !(0.0..=1.0).contains(&progression) {
        return Err(format!(
            "VALIDATION_ERROR: progression must be between 0.0 and 1.0, got {progression}"
        ));
    }
    if location_version < 1 {
        return Err("VALIDATION_ERROR: location_version must be >= 1".into());
    }
    if location_payload.len() > MAX_LOCATION_PAYLOAD_BYTES {
        return Err("VALIDATION_ERROR: location_payload exceeds size limit".into());
    }

    let conn = lock_db(db)?;
    let book = repository::find_book_by_id(&conn, &book_id)
        .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
        .ok_or_else(|| format!("BOOK_NOT_FOUND: no book with id {book_id}"))?;

    let location_cfi = match location_kind.as_str() {
        "epub_cfi" => {
            if !matches!(book.format, BookFormat::Epub) {
                return Err("VALIDATION_ERROR: epub_cfi location requires an EPUB book".into());
            }
            let cfi = location_payload.trim().to_string();
            if cfi.is_empty() || cfi.chars().count() > MAX_CFI_CHARS {
                return Err("VALIDATION_ERROR: invalid epub_cfi location payload".into());
            }
            Some(cfi)
        }
        "fixed_page" => {
            if !matches!(book.format, BookFormat::Cbz) {
                return Err("VALIDATION_ERROR: fixed_page location requires a CBZ comic".into());
            }
            if location_version != 1 {
                return Err("VALIDATION_ERROR: unsupported fixed_page location version".into());
            }
            let parsed: FixedPagePayloadV1 =
                serde_json::from_str(&location_payload).map_err(|_| {
                    "VALIDATION_ERROR: malformed fixed_page location payload".to_string()
                })?;
            if let Some(key) = parsed.page_key.as_deref() {
                if crate::formats::cbz::normalize_comic_path(key).is_err() {
                    return Err("VALIDATION_ERROR: invalid fixed_page page_key".into());
                }
            }
            let _ = parsed.page_index;
            None
        }
        "txt_anchor" => {
            if !matches!(book.format, BookFormat::Txt) {
                return Err("VALIDATION_ERROR: txt_anchor location requires a TXT book".into());
            }
            if location_version != 1 {
                return Err("VALIDATION_ERROR: unsupported txt_anchor location version".into());
            }
            let parsed: TxtAnchorPayloadV1 =
                serde_json::from_str(&location_payload).map_err(|_| {
                    "VALIDATION_ERROR: malformed txt_anchor location payload".to_string()
                })?;
            if parsed.encoding.trim().is_empty()
                || parsed.snippet_hash.trim().is_empty()
                || parsed.prefix_snippet.chars().count() > 256
                || parsed.suffix_snippet.chars().count() > 256
            {
                return Err("VALIDATION_ERROR: invalid txt_anchor payload fields".into());
            }
            let _ = (parsed.byte_offset, parsed.char_offset);
            None
        }
        _ => {
            return Err(format!(
                "VALIDATION_ERROR: unsupported location_kind '{location_kind}'"
            ));
        }
    };

    let progress = ReadingProgress {
        book_id,
        location_cfi,
        location_kind: Some(location_kind),
        location_version: Some(location_version),
        location_payload: Some(location_payload),
        content_revision: content_revision.and_then(|v| {
            let trimmed = v.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }),
        progression: Some(progression),
        updated_at: unix_epoch_millis(),
    };

    repository::upsert_reading_progress_and_state(&conn, &progress)
        .map_err(|_| "INTERNAL_ERROR: db upsert failed".to_string())?;

    repository::get_reading_progress(&conn, &progress.book_id)
        .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
        .ok_or_else(|| "INTERNAL_ERROR: progress was just saved but not found".to_string())
}

fn lock_db(db: &Mutex<Connection>) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
    db.lock()
        .map_err(|_| "INTERNAL_ERROR: db lock poisoned".to_string())
}

fn unix_epoch_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::models::SourceKind;
    use crate::source::SourceFingerprint;

    fn book(size: i64, modified: i64, package: Option<&str>) -> Book {
        Book {
            id: "book".into(),
            title: "Title".into(),
            authors: Vec::new(),
            format: BookFormat::Epub,
            cover_cache_path: None,
            source_locator: "old.epub".into(),
            source_kind: SourceKind::DesktopPath,
            file_size_bytes: size,
            last_modified_ts: modified,
            package_identifier: package.map(str::to_string),
            status: BookStatus::Available,
            status_detail: None,
            added_at: 0,
            updated_at: 0,
        }
    }

    fn fingerprint(size: i64, modified: i64) -> SourceFingerprint {
        SourceFingerprint {
            source_locator: "new.epub".into(),
            file_size_bytes: size,
            last_modified_ts: modified,
            head_sample: Vec::new(),
        }
    }

    #[test]
    fn relocation_uses_complete_size_and_mtime() {
        assert!(relocation_matches(
            &book(10, 20, Some("old")),
            &fingerprint(10, 20),
            &Some("different".into())
        ));
        assert!(!relocation_matches(
            &book(10, 20, Some("same")),
            &fingerprint(10, 21),
            &Some("same".into())
        ));
    }

    #[test]
    fn relocation_falls_back_to_package_when_metadata_is_unknown() {
        assert!(relocation_matches(
            &book(0, 0, Some("package")),
            &fingerprint(0, 0),
            &Some("package".into())
        ));
        assert!(!relocation_matches(
            &book(0, 0, None),
            &fingerprint(0, 0),
            &None
        ));
    }

    #[test]
    fn same_source_reimport_reuses_id_and_preserves_lifecycle_fields() {
        let mut existing = book(10, 20, Some("package"));
        existing.id = "stable-id".into();
        existing.source_locator = "same.epub".into();
        existing.status = BookStatus::Missing;
        existing.added_at = 123;
        let source = SelectedSource {
            source_locator: "same.epub".into(),
            source_kind: SourceKind::DesktopPath,
        };
        let fingerprint = SourceFingerprint {
            source_locator: "same.epub".into(),
            file_size_bytes: 11,
            last_modified_ts: 21,
            head_sample: Vec::new(),
        };
        let merged = merge_imported_book(
            Some(existing),
            "unused-new-id".into(),
            source,
            &fingerprint,
            ParsedImportMetadata {
                title: "Updated".into(),
                authors: vec!["Author".into()],
                package_identifier: Some("package".into()),
                cover_cache_path: None,
                status: BookStatus::Available,
                status_detail: None,
            },
            456,
        );

        assert_eq!(merged.id, "stable-id");
        assert_eq!(merged.added_at, 123);
        assert!(matches!(merged.status, BookStatus::Available));
    }

    #[test]
    fn generic_import_recovers_one_unique_missing_book() {
        let mut missing = book(10, 20, Some("package"));
        missing.id = "missing-id".into();
        missing.status = BookStatus::Missing;
        let matched =
            unique_recoverable_match(vec![missing], &fingerprint(10, 20), &Some("package".into()))
                .unwrap()
                .unwrap();
        assert_eq!(matched.id, "missing-id");

        assert!(unique_recoverable_match(
            Vec::new(),
            &fingerprint(10, 20),
            &Some("package".into())
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn generic_import_rejects_ambiguous_missing_matches() {
        let mut first = book(0, 0, Some("same-package"));
        first.id = "first".into();
        first.status = BookStatus::Missing;
        let mut second = first.clone();
        second.id = "second".into();

        let error = unique_recoverable_match(
            vec![first, second],
            &fingerprint(0, 0),
            &Some("same-package".into()),
        )
        .unwrap_err();
        assert!(error.starts_with("VALIDATION_ERROR:"));
    }

    #[test]
    fn resource_limit_metadata_error_is_not_downgraded_to_book_status() {
        let result = finish_import_metadata(
            Err("BOOK_RESOURCE_LIMIT_EXCEEDED: cover cache is full".to_string()),
            "book.epub",
        );

        match result {
            Err(error) => assert_eq!(error, "BOOK_RESOURCE_LIMIT_EXCEEDED: cover cache is full"),
            Ok(_) => panic!("resource limit must abort the import"),
        }
    }

    #[test]
    fn save_reading_progress_rejects_non_epub_book() {
        let conn = rusqlite::Connection::open_in_memory().expect("open mem db");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute(
            "INSERT INTO books VALUES ('txt-book','TXT Title','[]','txt',NULL,'/novel.txt','desktop_path',1024,2,NULL,'available',NULL,3,4)",
            [],
        )
        .expect("insert txt book");
        let db = Mutex::new(conn);

        let error = save_reading_progress(&db, "txt-book".into(), "epubcfi(/6/2)".into(), 0.5)
            .expect_err("TXT book must reject the EPUB-only progress command");
        assert!(error.starts_with("VALIDATION_ERROR:"));
    }

    #[test]
    fn save_reading_progress_enforces_cfi_character_limit() {
        let conn = rusqlite::Connection::open_in_memory().expect("open mem db");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute(
            "INSERT INTO books VALUES ('epub-book','EPUB Title','[]','epub',NULL,'/book.epub','desktop_path',1024,2,NULL,'available',NULL,3,4)",
            [],
        )
        .expect("insert epub book");
        let db = Mutex::new(conn);

        let empty = save_reading_progress(&db, "epub-book".into(), "   ".into(), 0.5)
            .expect_err("blank CFI must be rejected");
        assert!(empty.starts_with("VALIDATION_ERROR:"));

        let too_long = "x".repeat(MAX_CFI_CHARS + 1);
        let error = save_reading_progress(&db, "epub-book".into(), too_long, 0.5)
            .expect_err("CFI over 4096 characters must be rejected");
        assert!(error.starts_with("VALIDATION_ERROR:"));

        let boundary = "x".repeat(MAX_CFI_CHARS);
        let saved = save_reading_progress(&db, "epub-book".into(), boundary.clone(), 0.5)
            .expect("CFI at 4096 characters is accepted");
        assert_eq!(saved.location_cfi.as_deref(), Some(boundary.as_str()));
    }

    #[test]
    fn saving_progress_advances_independent_book_reading_state() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run_migrations(&conn).unwrap();
        conn.execute(
            "INSERT INTO books VALUES ('book','Title','[]','epub',NULL,'/book.epub','desktop_path',1,2,NULL,'available',NULL,3,4)",
            [],
        )
        .unwrap();
        let db = Mutex::new(conn);

        let saved = save_reading_progress(&db, "book".into(), "epubcfi(/6/2)".into(), 0.5).unwrap();

        let state = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT started_at,last_read_at FROM book_reading_state WHERE book_id='book'",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .unwrap();
        assert_eq!(state, (saved.updated_at, saved.updated_at));
    }

    #[test]
    fn save_reading_location_validates_txt_anchor_and_keeps_location_cfi_null() {
        let conn = rusqlite::Connection::open_in_memory().expect("open mem db");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute(
            "INSERT INTO books VALUES ('txt-book','TXT Title','[]','txt',NULL,'/novel.txt','desktop_path',1024,2,NULL,'available',NULL,3,4)",
            [],
        )
        .expect("insert txt book");
        let db = Mutex::new(conn);

        let payload = serde_json::json!({
            "byte_offset": 512,
            "char_offset": 200,
            "chapter_index": 1,
            "encoding": "utf-8",
            "prefix_snippet": "夜色渐深",
            "suffix_snippet": "街灯微亮",
            "snippet_hash": "abcd1234"
        })
        .to_string();

        let saved = save_reading_location(
            &db,
            "txt-book".into(),
            "txt_anchor".into(),
            1,
            payload.clone(),
            Some("sha256:deadbeef:enc:utf-8".into()),
            0.35,
        )
        .expect("save txt_anchor");

        assert_eq!(saved.location_cfi, None);
        assert_eq!(saved.location_kind.as_deref(), Some("txt_anchor"));
        assert_eq!(saved.location_version, Some(1));
        assert_eq!(saved.location_payload.as_deref(), Some(payload.as_str()));
        assert_eq!(
            saved.content_revision.as_deref(),
            Some("sha256:deadbeef:enc:utf-8")
        );

        // Reject epub_cfi for a TXT book
        let wrong_kind = save_reading_location(
            &db,
            "txt-book".into(),
            "epub_cfi".into(),
            1,
            "epubcfi(/6/2)".into(),
            None,
            0.5,
        )
        .expect_err("epub_cfi rejected for TXT");
        assert!(wrong_kind.starts_with("VALIDATION_ERROR:"));

        // Reject malformed JSON for txt_anchor
        let bad_payload = save_reading_location(
            &db,
            "txt-book".into(),
            "txt_anchor".into(),
            1,
            "{\"bad\":true}".into(),
            None,
            0.5,
        )
        .expect_err("malformed payload rejected");
        assert!(bad_payload.starts_with("VALIDATION_ERROR:"));
    }
}
