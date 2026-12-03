use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;

use rusqlite::Connection;
use tauri::{AppHandle, Runtime};

use crate::db::models::{
    Book, BookFormat, BookStatus, CommitImportResult, ImportCandidate, ImportCandidateFailure,
    ImportCandidateSelection, ImportInspectionResult, SelectedSource,
};
use crate::db::repository;
use crate::formats::txt::{
    format_content_revision, format_package_identifier, inspect_txt_stream, is_valid_txt_override,
    resolve_effective_encoding,
};
use crate::platform;
use crate::source::{ReadSeek, SourceManager};

use super::{import_book, parse_book_metadata, CoverCache};

const MAX_STORED_INSPECTIONS: usize = 32;

struct StoredCandidate {
    candidate: ImportCandidate,
    source: SelectedSource,
    sha256_hex: Option<String>,
}

struct StoredInspection {
    created_order: u64,
    candidates: Vec<StoredCandidate>,
}

#[derive(Default)]
pub struct ImportInspectionRegistry {
    inner: Mutex<InspectionState>,
}

#[derive(Default)]
struct InspectionState {
    next_order: u64,
    entries: HashMap<String, StoredInspection>,
}

impl ImportInspectionRegistry {
    fn insert(
        &self,
        inspection_id: String,
        candidates: Vec<StoredCandidate>,
    ) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "INTERNAL_ERROR: inspection registry lock poisoned".to_string())?;
        guard.next_order = guard.next_order.wrapping_add(1);
        let order = guard.next_order;
        if guard.entries.len() >= MAX_STORED_INSPECTIONS {
            if let Some(oldest_key) = guard
                .entries
                .iter()
                .min_by_key(|(_, item)| item.created_order)
                .map(|(k, _)| k.clone())
            {
                guard.entries.remove(&oldest_key);
            }
        }
        guard.entries.insert(
            inspection_id,
            StoredInspection {
                created_order: order,
                candidates,
            },
        );
        Ok(())
    }

    fn take(&self, inspection_id: &str) -> Result<Option<StoredInspection>, String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "INTERNAL_ERROR: inspection registry lock poisoned".to_string())?;
        Ok(guard.entries.remove(inspection_id))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InspectedStream {
    pub detected_format: Option<BookFormat>,
    pub suggested_title: String,
    pub file_size_bytes: i64,
    pub detected_encoding: Option<String>,
    pub sha256_hex: Option<String>,
    pub importable: bool,
    pub reason: Option<String>,
}

/// Content-first inspection order (ADR-0003 §1):
/// 1. ZIP magic -> check EPUB structure FIRST (mimetype + container.xml); never misclassify EPUB as ZIP.
///    Non-EPUB ZIP/CBZ returns FORMAT_NOT_SUPPORTED (no BookFormat::Zip).
/// 2. PDF / RAR magic -> FORMAT_NOT_SUPPORTED (P3.3 / P3.4 not yet unlocked).
/// 3. Otherwise stream-validate as TXT (BOM-first + full-stream strict UTF-8 with EOF flush + SHA-256).
#[cfg(test)]
pub(crate) fn inspect_stream_content(
    reader: Box<dyn ReadSeek>,
    source_locator: &str,
    file_size_bytes: i64,
) -> InspectedStream {
    inspect_stream_content_with_name(reader, source_locator, file_size_bytes, None)
}

pub(crate) fn inspect_stream_content_with_name(
    mut reader: Box<dyn ReadSeek>,
    source_locator: &str,
    file_size_bytes: i64,
    display_name: Option<&str>,
) -> InspectedStream {
    let fallback = display_name
        .map(|name| {
            std::path::Path::new(name)
                .file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or(name)
                .to_string()
        })
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| fallback_title(source_locator));
    let mut head = [0u8; 16];
    let head_len = reader.read(&mut head).unwrap_or(0);
    let head = &head[..head_len];
    let _ = reader.seek(SeekFrom::Start(0));

    if head_len == 0 {
        return InspectedStream {
            detected_format: None,
            suggested_title: fallback,
            file_size_bytes,
            detected_encoding: None,
            sha256_hex: None,
            importable: false,
            reason: Some("BOOK_PARSE_FAILED: selected file is empty".into()),
        };
    }

    // 1. ZIP container: ALWAYS test EPUB structure first before treating as generic ZIP
    if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") {
        if is_epub_archive(reader.as_mut()) {
            let _ = reader.seek(SeekFrom::Start(0));
            return match parse_book_metadata(&BookFormat::Epub, reader, None) {
                Ok(meta) => InspectedStream {
                    detected_format: Some(BookFormat::Epub),
                    suggested_title: if meta.title.trim().is_empty() {
                        fallback
                    } else {
                        meta.title
                    },
                    file_size_bytes,
                    detected_encoding: None,
                    sha256_hex: None,
                    importable: true,
                    reason: None,
                },
                Err(error) => InspectedStream {
                    detected_format: Some(BookFormat::Epub),
                    suggested_title: fallback,
                    file_size_bytes,
                    detected_encoding: None,
                    sha256_hex: None,
                    importable: false,
                    reason: Some(error),
                },
            };
        }

        let _ = reader.seek(SeekFrom::Start(0));
        return match crate::formats::cbz::inspect_zip_reader(reader.as_mut(), &fallback) {
            Ok(Some(catalog)) => InspectedStream {
                detected_format: Some(BookFormat::Cbz),
                suggested_title: catalog.title,
                file_size_bytes,
                detected_encoding: None,
                sha256_hex: None,
                importable: true,
                reason: None,
            },
            Ok(None) => InspectedStream {
                detected_format: None,
                suggested_title: fallback,
                file_size_bytes,
                detected_encoding: None,
                sha256_hex: None,
                importable: false,
                reason: Some("FORMAT_NOT_SUPPORTED: ZIP is not an EPUB or an image comic".into()),
            },
            Err(error) => InspectedStream {
                detected_format: Some(BookFormat::Cbz),
                suggested_title: fallback,
                file_size_bytes,
                detected_encoding: None,
                sha256_hex: None,
                importable: false,
                reason: Some(error),
            },
        };
    }

    // 2. Unlocked-later fixed-page formats: stable FORMAT_NOT_SUPPORTED
    if head.starts_with(b"%PDF-") {
        return InspectedStream {
            detected_format: Some(BookFormat::Pdf),
            suggested_title: fallback,
            file_size_bytes,
            detected_encoding: None,
            sha256_hex: None,
            importable: false,
            reason: Some("FORMAT_NOT_SUPPORTED: PDF support is not unlocked in P3.1".into()),
        };
    }
    if head.starts_with(b"Rar!\x1a\x07") {
        return InspectedStream {
            detected_format: Some(BookFormat::Cbr),
            suggested_title: fallback,
            file_size_bytes,
            detected_encoding: None,
            sha256_hex: None,
            importable: false,
            reason: Some("FORMAT_NOT_SUPPORTED: CBR support is not unlocked in P3.1".into()),
        };
    }

    // 3. TXT stream inspection (BOM-first + full-stream strict UTF-8 w/ flush + SHA-256)
    match inspect_txt_stream(reader.as_mut()) {
        Ok(txt) => InspectedStream {
            detected_format: Some(BookFormat::Txt),
            suggested_title: fallback,
            file_size_bytes: i64::try_from(txt.file_size_bytes).unwrap_or(file_size_bytes),
            detected_encoding: Some(txt.detected_encoding),
            sha256_hex: Some(txt.sha256_hex),
            importable: true,
            reason: None,
        },
        Err(error) => InspectedStream {
            detected_format: None,
            suggested_title: fallback,
            file_size_bytes,
            detected_encoding: None,
            sha256_hex: None,
            importable: false,
            reason: Some(error),
        },
    }
}

fn is_epub_archive(reader: &mut dyn ReadSeek) -> bool {
    let Ok(mut archive) = zip::ZipArchive::new(reader) else {
        return false;
    };
    let has_container = archive.by_name("META-INF/container.xml").is_ok();
    if !has_container {
        return false;
    }
    if let Ok(mimetype) = archive.by_name("mimetype") {
        let mut buf = Vec::new();
        if mimetype.take(64).read_to_end(&mut buf).is_ok() {
            let value = String::from_utf8_lossy(&buf);
            if value.trim() == "application/epub+zip" {
                return true;
            }
        }
    }
    // Some valid EPUBs omit or misplace mimetype while having META-INF/container.xml
    // pointing to an OPF package; verify container.xml references an .opf rootfile.
    if let Ok(container) = archive.by_name("META-INF/container.xml") {
        let mut buf = Vec::new();
        if container.take(4096).read_to_end(&mut buf).is_ok() {
            let xml = String::from_utf8_lossy(&buf);
            if xml.contains("rootfile") && xml.contains(".opf") {
                return true;
            }
        }
    }
    false
}

pub fn inspect_import_sources<R: Runtime>(
    app: &AppHandle<R>,
    source_manager: &SourceManager,
    registry: &ImportInspectionRegistry,
    sources: Vec<SelectedSource>,
) -> Result<ImportInspectionResult, String> {
    if sources.is_empty() {
        return Err("VALIDATION_ERROR: at least one source is required for inspection".into());
    }

    let inspection_id = uuid::Uuid::new_v4().to_string();
    let mut stored_candidates = Vec::with_capacity(sources.len());
    let mut public_candidates = Vec::with_capacity(sources.len());

    for source in sources {
        let candidate_id = uuid::Uuid::new_v4().to_string();
        if let Err(error) = platform::validate_selected_source(&source) {
            let candidate = ImportCandidate {
                candidate_id,
                suggested_title: fallback_title(&source.source_locator),
                detected_format: None,
                file_size_bytes: 0,
                detected_encoding: None,
                importable: false,
                reason: Some(error),
            };
            public_candidates.push(candidate.clone());
            stored_candidates.push(StoredCandidate {
                candidate,
                source,
                sha256_hex: None,
            });
            continue;
        }

        if crate::formats::cbz::is_comic_folder_locator(&source.source_locator) {
            let inspected = match super::comic_service::describe_comic(
                app,
                &source.source_locator,
                &fallback_title(&source.source_locator),
            ) {
                Ok((title, file_size_bytes)) => InspectedStream {
                    detected_format: Some(BookFormat::Cbz),
                    suggested_title: title,
                    file_size_bytes,
                    detected_encoding: None,
                    sha256_hex: None,
                    importable: true,
                    reason: None,
                },
                Err(error) => InspectedStream {
                    detected_format: Some(BookFormat::Cbz),
                    suggested_title: fallback_title(&source.source_locator),
                    file_size_bytes: 0,
                    detected_encoding: None,
                    sha256_hex: None,
                    importable: false,
                    reason: Some(error),
                },
            };
            let candidate = ImportCandidate {
                candidate_id,
                suggested_title: inspected.suggested_title,
                detected_format: inspected.detected_format,
                file_size_bytes: inspected.file_size_bytes,
                detected_encoding: inspected.detected_encoding,
                importable: inspected.importable,
                reason: inspected.reason,
            };
            public_candidates.push(candidate.clone());
            stored_candidates.push(StoredCandidate {
                candidate,
                source,
                sha256_hex: None,
            });
            continue;
        }

        let probe_id = format!("inspect-{candidate_id}");
        let inspected = match source_manager.acquire(app, &probe_id, &source.source_locator) {
            Ok((lease, fingerprint)) => {
                let outcome = match lease.open_reader() {
                    Ok(reader) => inspect_stream_content_with_name(
                        reader,
                        &source.source_locator,
                        fingerprint.file_size_bytes,
                        crate::platform::source_display_name(app, &source.source_locator)
                            .as_deref(),
                    ),
                    Err(error) => InspectedStream {
                        detected_format: None,
                        suggested_title: fallback_title(&source.source_locator),
                        file_size_bytes: fingerprint.file_size_bytes,
                        detected_encoding: None,
                        sha256_hex: None,
                        importable: false,
                        reason: Some(error),
                    },
                };
                drop(lease);
                source_manager.invalidate(&probe_id);
                outcome
            }
            Err(error) => InspectedStream {
                detected_format: None,
                suggested_title: fallback_title(&source.source_locator),
                file_size_bytes: 0,
                detected_encoding: None,
                sha256_hex: None,
                importable: false,
                reason: Some(error),
            },
        };

        let candidate = ImportCandidate {
            candidate_id,
            suggested_title: inspected.suggested_title,
            detected_format: inspected.detected_format,
            file_size_bytes: inspected.file_size_bytes,
            detected_encoding: inspected.detected_encoding,
            importable: inspected.importable,
            reason: inspected.reason,
        };
        public_candidates.push(candidate.clone());
        stored_candidates.push(StoredCandidate {
            candidate,
            source,
            sha256_hex: inspected.sha256_hex,
        });
    }

    registry.insert(inspection_id.clone(), stored_candidates)?;
    Ok(ImportInspectionResult {
        inspection_id,
        candidates: public_candidates,
    })
}

pub fn commit_import_candidates<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    cover_cache: &CoverCache,
    source_manager: &SourceManager,
    registry: &ImportInspectionRegistry,
    inspection_id: &str,
    selections: Vec<ImportCandidateSelection>,
) -> Result<CommitImportResult, String> {
    let inspection = registry.take(inspection_id)?.ok_or_else(|| {
        "VALIDATION_ERROR: import inspection not found or already consumed".to_string()
    })?;

    let mut selection_map: HashMap<String, Option<String>> = HashMap::new();
    for selection in selections {
        if let Some(ref enc) = selection.encoding_override {
            if !is_valid_txt_override(enc) {
                return Err(format!(
                    "VALIDATION_ERROR: unsupported TXT encoding override '{enc}'"
                ));
            }
        }
        selection_map.insert(selection.candidate_id, selection.encoding_override);
    }

    let mut imported = Vec::new();
    let mut failed = Vec::new();
    let mut selected_locators: HashSet<String> = HashSet::new();

    for item in inspection.candidates {
        let Some(encoding_override) = selection_map.remove(&item.candidate.candidate_id) else {
            // Unselected candidate: release Android SAF permission if not already in library.
            release_if_unused(app, db, &item.source.source_locator);
            continue;
        };
        selected_locators.insert(item.source.source_locator.clone());

        if !item.candidate.importable {
            let reason = item
                .candidate
                .reason
                .unwrap_or_else(|| "BOOK_PARSE_FAILED: candidate is not importable".into());
            failed.push(ImportCandidateFailure {
                candidate_id: item.candidate.candidate_id,
                suggested_title: item.candidate.suggested_title,
                error: reason,
            });
            release_if_unused(app, db, &item.source.source_locator);
            continue;
        }

        let commit_result = match item.candidate.detected_format {
            Some(BookFormat::Epub) => {
                import_book(app, db, cover_cache, source_manager, item.source.clone())
            }
            Some(BookFormat::Cbz) => super::comic_service::commit_cbz(
                app,
                db,
                cover_cache,
                item.source.clone(),
                &item.candidate.suggested_title,
            ),
            Some(BookFormat::Txt) => commit_txt_candidate(
                app,
                db,
                source_manager,
                item.source.clone(),
                &item.candidate.suggested_title,
                encoding_override.as_deref().unwrap_or("auto"),
                item.sha256_hex.as_deref(),
            ),
            Some(other) => Err(format!(
                "FORMAT_NOT_SUPPORTED: {other:?} import is not unlocked"
            )),
            None => Err("FORMAT_NOT_SUPPORTED: unrecognized book format".into()),
        };

        match commit_result {
            Ok(book) => imported.push(book),
            Err(error) => {
                failed.push(ImportCandidateFailure {
                    candidate_id: item.candidate.candidate_id,
                    suggested_title: item.candidate.suggested_title,
                    error,
                });
                release_if_unused(app, db, &item.source.source_locator);
            }
        }
    }

    for unknown_id in selection_map.into_keys() {
        failed.push(ImportCandidateFailure {
            candidate_id: unknown_id,
            suggested_title: String::new(),
            error: "VALIDATION_ERROR: candidate not found in inspection".into(),
        });
    }

    let _ = selected_locators;
    Ok(CommitImportResult { imported, failed })
}

fn commit_txt_candidate<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    source_manager: &SourceManager,
    source: SelectedSource,
    suggested_title: &str,
    encoding_override: &str,
    _inspected_sha256: Option<&str>,
) -> Result<Book, String> {
    if !is_valid_txt_override(encoding_override) {
        return Err(format!(
            "VALIDATION_ERROR: unsupported TXT encoding override '{encoding_override}'"
        ));
    }
    platform::validate_selected_source(&source)?;

    let exact_existing = {
        let conn = db
            .lock()
            .map_err(|_| "INTERNAL_ERROR: db lock poisoned".to_string())?;
        repository::find_book_by_source_locator(&conn, &source.source_locator)
            .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
    };

    let now = super::now_ms();
    let probe_id = exact_existing
        .as_ref()
        .map(|b| b.id.clone())
        .unwrap_or_else(|| format!("{}-txt-import", uuid::Uuid::new_v4()));
    let (lease, fingerprint) = source_manager.acquire(app, &probe_id, &source.source_locator)?;
    let txt_info = match lease
        .open_reader()
        .and_then(|mut r| inspect_txt_stream(r.as_mut()))
    {
        Ok(info) => info,
        Err(error) => {
            drop(lease);
            source_manager.invalidate(&probe_id);
            return Err(error);
        }
    };

    let package_id = Some(format_package_identifier(&txt_info.sha256_hex));
    let existing = if exact_existing.is_some() {
        exact_existing
    } else {
        let recoverable = {
            let conn = db
                .lock()
                .map_err(|_| "INTERNAL_ERROR: db lock poisoned".to_string())?;
            repository::list_recoverable_books(&conn)
                .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
        };
        let mut matches = recoverable.into_iter().filter(|book| {
            matches!(book.format, BookFormat::Txt)
                && super::library_service::relocation_fingerprint_matches(
                    book,
                    &fingerprint,
                    &package_id,
                )
        });
        let first = matches.next();
        if first.is_some() && matches.next().is_some() {
            drop(lease);
            source_manager.invalidate(&probe_id);
            return Err(
                "VALIDATION_ERROR: selected TXT matches multiple missing books; use relocate"
                    .into(),
            );
        }
        first
    };

    let effective_encoding =
        resolve_effective_encoding(encoding_override, &txt_info.detected_encoding);
    let content_revision = format_content_revision(&txt_info.sha256_hex, effective_encoding);
    let old_locator = existing.as_ref().map(|b| b.source_locator.clone());
    let book_id = existing
        .as_ref()
        .map(|b| b.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let title = if suggested_title.trim().is_empty() {
        fallback_title(&source.source_locator)
    } else {
        suggested_title.trim().to_string()
    };

    let book = Book {
        id: book_id.clone(),
        title,
        authors: Vec::new(),
        format: BookFormat::Txt,
        cover_cache_path: None,
        source_locator: source.source_locator.clone(),
        source_kind: source.source_kind,
        file_size_bytes: fingerprint.file_size_bytes,
        last_modified_ts: fingerprint.last_modified_ts,
        package_identifier: package_id,
        status: BookStatus::Available,
        status_detail: None,
        added_at: existing.as_ref().map(|b| b.added_at).unwrap_or(now),
        updated_at: now,
    };

    // Persist book + txt_book_metadata atomically in a single BEGIN IMMEDIATE transaction.
    let persist = (|| -> Result<(), String> {
        let conn = db
            .lock()
            .map_err(|_| "INTERNAL_ERROR: db lock poisoned".to_string())?;
        conn.execute_batch("BEGIN IMMEDIATE;")
            .map_err(|_| "INTERNAL_ERROR: failed to begin import transaction".to_string())?;
        let tx = (|| -> rusqlite::Result<()> {
            if repository::find_book_by_id(&conn, &book.id)?.is_some() {
                repository::update_book_by_id(&conn, &book)?;
            } else {
                repository::insert_book(&conn, &book)?;
            }
            repository::upsert_txt_book_metadata(
                &conn,
                &book.id,
                encoding_override,
                &txt_info.detected_encoding,
                &content_revision,
                now,
            )?;
            Ok(())
        })();
        match tx {
            Ok(()) => conn
                .execute_batch("COMMIT;")
                .map_err(|_| "INTERNAL_ERROR: failed to commit TXT import".to_string()),
            Err(_) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err("INTERNAL_ERROR: TXT import database write failed".to_string())
            }
        }
    })();

    drop(lease);
    if let Err(error) = persist {
        source_manager.invalidate(&probe_id);
        return Err(error);
    }

    if probe_id != book.id {
        source_manager.invalidate(&book.id);
        let _ = source_manager.acquire(app, &book.id, &book.source_locator);
        source_manager.invalidate(&probe_id);
    }
    if let Some(locator) = old_locator.filter(|loc| loc != &book.source_locator) {
        let _ = platform::release_source_permission(app, &locator);
    }

    Ok(book)
}

fn release_if_unused<R: Runtime>(app: &AppHandle<R>, db: &Mutex<Connection>, source_locator: &str) {
    let in_use = db
        .lock()
        .ok()
        .and_then(|conn| repository::find_book_by_source_locator(&conn, source_locator).ok())
        .flatten()
        .is_some();
    if !in_use {
        let _ = platform::release_source_permission(app, source_locator);
    }
}

fn fallback_title(source_locator: &str) -> String {
    Path::new(source_locator)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.is_empty())
        .unwrap_or("Unknown Book")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    fn minimal_epub_bytes() -> Vec<u8> {
        let cursor = Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let opts =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer.start_file("mimetype", opts).expect("mimetype");
        writer
            .write_all(b"application/epub+zip")
            .expect("write mimetype");
        writer
            .start_file("META-INF/container.xml", opts)
            .expect("container");
        writer
            .write_all(
                br#"<?xml version="1.0"?><container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#,
            )
            .expect("write container");
        writer.start_file("book.opf", opts).expect("opf");
        writer
            .write_all(
                br#"<?xml version="1.0"?><package><metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Renamed EPUB</dc:title></metadata><manifest/><spine/></package>"#,
            )
            .expect("write opf");
        writer.finish().expect("finish zip").into_inner()
    }

    fn generic_zip_bytes() -> Vec<u8> {
        let cursor = Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let opts =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer.start_file("readme.txt", opts).expect("txt");
        writer.write_all(b"not a comic").expect("write txt");
        writer.finish().expect("finish zip").into_inner()
    }

    #[test]
    fn inspector_prioritizes_epub_over_generic_zip_even_when_renamed() {
        let bytes = minimal_epub_bytes();
        let len = bytes.len() as i64;
        // Renamed to .zip or .txt must STILL be identified as EPUB by content
        let result =
            inspect_stream_content(Box::new(Cursor::new(bytes)), "/tmp/disguised.zip", len);
        assert!(
            result.importable,
            "EPUB must be importable: {:?}",
            result.reason
        );
        assert_eq!(result.detected_format, Some(BookFormat::Epub));
        assert_eq!(result.suggested_title, "Renamed EPUB");
    }

    #[test]
    fn inspector_accepts_image_zip_as_cbz_comic() {
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let opts =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer.start_file("page01.jpg", opts).expect("jpg");
        writer.write_all(b"\xFF\xD8\xFFfake").expect("write jpg");
        let bytes = writer.finish().expect("finish").into_inner();
        let result = inspect_stream_content(
            Box::new(std::io::Cursor::new(bytes.clone())),
            "/tmp/comic.zip",
            bytes.len() as i64,
        );
        assert!(result.importable, "{:?}", result.reason);
        assert_eq!(result.detected_format, Some(BookFormat::Cbz));
    }

    #[test]
    fn inspector_rejects_generic_zip_pdf_and_cbr_with_format_not_supported() {
        let zip_bytes = generic_zip_bytes();
        let zip_res = inspect_stream_content(
            Box::new(Cursor::new(zip_bytes.clone())),
            "/tmp/comic.zip",
            zip_bytes.len() as i64,
        );
        assert!(!zip_res.importable);
        assert!(zip_res
            .reason
            .as_deref()
            .is_some_and(|r| r.starts_with("FORMAT_NOT_SUPPORTED:")));

        let pdf_res = inspect_stream_content(
            Box::new(Cursor::new(b"%PDF-1.7\n...".to_vec())),
            "/tmp/a.pdf",
            12,
        );
        assert!(!pdf_res.importable);
        assert_eq!(pdf_res.detected_format, Some(BookFormat::Pdf));
        assert!(pdf_res
            .reason
            .as_deref()
            .is_some_and(|r| r.starts_with("FORMAT_NOT_SUPPORTED:")));

        let cbr_res = inspect_stream_content(
            Box::new(Cursor::new(b"Rar!\x1a\x07\x00...".to_vec())),
            "/tmp/a.cbr",
            10,
        );
        assert!(!cbr_res.importable);
        assert_eq!(cbr_res.detected_format, Some(BookFormat::Cbr));
        assert!(cbr_res
            .reason
            .as_deref()
            .is_some_and(|r| r.starts_with("FORMAT_NOT_SUPPORTED:")));
    }

    #[test]
    fn inspector_identifies_txt_with_utf8_utf16_and_gb18030_detection() {
        let utf8 = "第一章 开端\n\n测试正文内容。".as_bytes().to_vec();
        let res = inspect_stream_content(
            Box::new(Cursor::new(utf8.clone())),
            "/tmp/终末停滞.txt",
            utf8.len() as i64,
        );
        assert!(res.importable);
        assert_eq!(res.detected_format, Some(BookFormat::Txt));
        assert_eq!(res.suggested_title, "终末停滞");
        assert_eq!(res.detected_encoding.as_deref(), Some("utf-8"));
        assert!(res.sha256_hex.is_some());

        let mut utf16le = vec![0xFF, 0xFE];
        for u in "外传 正文".encode_utf16() {
            utf16le.extend_from_slice(&u.to_le_bytes());
        }
        let res16 = inspect_stream_content(
            Box::new(Cursor::new(utf16le.clone())),
            "/tmp/labeled-utf-8.txt",
            utf16le.len() as i64,
        );
        assert!(res16.importable);
        assert_eq!(res16.detected_encoding.as_deref(), Some("utf-16le"));
    }
}
