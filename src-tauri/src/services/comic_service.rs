//! 把本地漫画接进现有的导入、书架和阅读协议。
//!
//! 一个 CBZ、一个纯图片 ZIP，或一个 Mihon 那样的漫画文件夹，都变成书架上的一本书。
//! 章节只用来跳转；阅读进度记的是这本书里的页码。

use std::path::Path;
use std::sync::Mutex;

use rusqlite::{Connection, OptionalExtension};
use tauri::{AppHandle, Runtime};

use crate::db::catalog_repository;
use crate::db::models::{
    Book, BookFormat, BookSeries, BookStatus, ComicChapterInfo, ComicOutline, ComicPageInfo,
    SelectedSource, Tag,
};
use crate::db::repository;
use crate::formats::capabilities::ResourceContent;
#[cfg(target_os = "android")]
use crate::formats::cbz::ListedFile;
use crate::formats::cbz::{
    self, catalog_from_zip, is_comic_folder_locator, write_cover_file, ComicCatalog,
};
use crate::platform;
use crate::source::SourceFingerprint;

use super::CoverCache;

struct LoadedComic {
    catalog: ComicCatalog,
    cover_bytes: Option<Vec<u8>>,
    file_size_bytes: i64,
    last_modified_ts: i64,
}

pub fn describe_comic<R: Runtime>(
    app: &AppHandle<R>,
    locator: &str,
    fallback_title: &str,
) -> Result<(String, i64), String> {
    let loaded = load_comic(app, locator, fallback_title)?;
    Ok((loaded.catalog.title, loaded.file_size_bytes))
}

pub fn commit_cbz<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    cover_cache: &CoverCache,
    source: SelectedSource,
    fallback_title: &str,
) -> Result<Book, String> {
    platform::validate_selected_source(&source)?;
    let loaded = load_comic(app, &source.source_locator, fallback_title)?;
    let now = super::now_ms();

    let exact_existing = {
        let conn = lock(db)?;
        repository::find_book_by_source_locator(&conn, &source.source_locator)
            .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
    };
    let package_id = Some(loaded.catalog.content_revision.clone());
    let existing = if exact_existing.is_some() {
        exact_existing
    } else {
        find_recoverable_cbz(db, &loaded, package_id.as_deref())?
    };

    let book_id = existing
        .as_ref()
        .map(|book| book.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let old_cover = existing
        .as_ref()
        .and_then(|book| book.cover_cache_path.clone());
    let cover_cache_path = match loaded.cover_bytes.as_deref() {
        Some(bytes) => {
            let key = loaded.catalog.cover_key.as_deref().unwrap_or("cover.jpg");
            let path = write_cover_file(cover_cache.directory(), &book_id, key, bytes)?;
            Some(path)
        }
        None => None,
    };
    if let Some(path) = cover_cache_path.as_deref() {
        if let Err(error) =
            cover_cache.admit_candidate(Path::new(path), old_cover.as_deref().map(Path::new))
        {
            let _ =
                cover_cache.discard_candidate(Path::new(path), old_cover.as_deref().map(Path::new));
            return Err(error);
        }
    }

    let old_locator = existing.as_ref().map(|book| book.source_locator.clone());
    let book = Book {
        id: book_id.clone(),
        title: loaded.catalog.title.clone(),
        authors: loaded.catalog.authors.clone(),
        format: BookFormat::Cbz,
        cover_cache_path: cover_cache_path.clone(),
        source_locator: source.source_locator.clone(),
        source_kind: source.source_kind.clone(),
        file_size_bytes: loaded.file_size_bytes,
        last_modified_ts: loaded.last_modified_ts,
        package_identifier: package_id,
        status: BookStatus::Available,
        status_detail: None,
        added_at: existing.as_ref().map(|book| book.added_at).unwrap_or(now),
        updated_at: now,
    };

    let persist = (|| -> Result<(), String> {
        let conn = lock(db)?;
        conn.execute_batch("BEGIN IMMEDIATE;")
            .map_err(|_| "INTERNAL_ERROR: failed to begin comic import".to_string())?;
        let write = (|| -> Result<(), String> {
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
        match write {
            Ok(()) => conn
                .execute_batch("COMMIT;")
                .map_err(|_| "INTERNAL_ERROR: failed to commit comic import".to_string()),
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(error)
            }
        }
    })();
    if let Err(error) = persist {
        if let Some(path) = cover_cache_path.as_deref() {
            let _ =
                cover_cache.discard_candidate(Path::new(path), old_cover.as_deref().map(Path::new));
        }
        return Err(error);
    }
    // replace_tags 自带 BEGIN IMMEDIATE 事务；SQLite 不允许嵌套事务，
    // 所以系列与标签挂载必须在书籍写入事务提交之后单独进行。
    // 挂载失败留下的是未打标签的书，重新导入会幂等重挂，可自愈。
    {
        let conn = lock(db)?;
        attach_series_and_tags(&conn, &book.id, &loaded.catalog, now)?;
    }
    let _ =
        cover_cache.remove_replaced_cover(old_cover.as_deref(), book.cover_cache_path.as_deref());
    if let Some(locator) = old_locator.filter(|locator| locator != &book.source_locator) {
        let _ = platform::release_source_permission(app, &locator);
    }
    Ok(book)
}

pub fn comic_outline<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    book_id: &str,
) -> Result<ComicOutline, String> {
    let book = load_cbz_book(db, book_id)?;
    let loaded = load_comic(app, &book.source_locator, &book.title)?;
    let prefs = stored_prefs(db, book_id)?;
    Ok(finish_outline(outline_from(&loaded.catalog, &prefs)))
}

pub fn set_comic_reading_preferences<R: Runtime>(
    app: &AppHandle<R>,
    db: &Mutex<Connection>,
    book_id: &str,
    reading_direction: &str,
    page_layout: &str,
) -> Result<ComicOutline, String> {
    let direction = match reading_direction {
        "inherit" => None,
        "ltr" | "rtl" => Some(reading_direction.to_string()),
        _ => {
            return Err(format!(
                "VALIDATION_ERROR: unsupported comic reading direction '{reading_direction}'"
            ))
        }
    };
    if page_layout != "single" && page_layout != "continuous_vertical" {
        return Err(format!(
            "VALIDATION_ERROR: unsupported comic page layout '{page_layout}'"
        ));
    }
    let _ = load_cbz_book(db, book_id)?;
    {
        let conn = lock(db)?;
        repository::upsert_book_fixed_page_prefs(
            &conn,
            book_id,
            direction.as_deref(),
            Some(page_layout),
            super::now_ms(),
        )
        .map_err(|_| "INTERNAL_ERROR: failed to save comic reading preferences".to_string())?;
    }
    comic_outline(app, db, book_id)
}

pub fn read_comic_folder_page<R: Runtime>(
    app: &AppHandle<R>,
    locator: &str,
    key: &str,
) -> Result<ResourceContent, String> {
    let bytes = if platform::is_android_tree_uri(locator) {
        read_android_page(app, locator, key)?
    } else {
        cbz::read_folder_image(Path::new(locator), key)?
    };
    Ok(ResourceContent {
        body: bytes,
        mime: cbz::image_mime(key).to_string(),
    })
}

pub fn folder_fingerprint<R: Runtime>(
    app: &AppHandle<R>,
    locator: &str,
) -> Result<(SourceFingerprint, Option<String>), String> {
    let loaded = load_comic(app, locator, "漫画")?;
    Ok((
        SourceFingerprint {
            source_locator: locator.to_string(),
            file_size_bytes: loaded.file_size_bytes,
            last_modified_ts: loaded.last_modified_ts,
            head_sample: Vec::new(),
        },
        Some(loaded.catalog.content_revision),
    ))
}

fn load_comic<R: Runtime>(
    app: &AppHandle<R>,
    locator: &str,
    fallback_title: &str,
) -> Result<LoadedComic, String> {
    if platform::is_android_tree_uri(locator) {
        return load_android_folder(app, locator, fallback_title);
    }
    if is_comic_folder_locator(locator) {
        let root = Path::new(locator);
        let catalog = cbz::load_folder_catalog(root)?;
        let cover_bytes = catalog
            .cover_key
            .as_deref()
            .and_then(|key| cbz::read_folder_image(root, key).ok());
        let (file_size_bytes, last_modified_ts) = cbz::folder_identity(root)?;
        return Ok(LoadedComic {
            catalog,
            cover_bytes,
            file_size_bytes,
            last_modified_ts,
        });
    }
    let metadata = platform::validate_source_file(app, locator)?;
    let mut file = platform::open_source_file(app, locator)?;
    let catalog = catalog_from_zip(&mut file, fallback_title, true)?;
    let cover_bytes = catalog
        .cover_key
        .as_deref()
        .and_then(|key| cbz::read_comic_image_from_zip(&mut file, key).ok());
    Ok(LoadedComic {
        catalog,
        cover_bytes,
        file_size_bytes: metadata.file_size_bytes,
        last_modified_ts: metadata.last_modified_ts,
    })
}

fn load_android_folder<R: Runtime>(
    app: &AppHandle<R>,
    locator: &str,
    fallback_title: &str,
) -> Result<LoadedComic, String> {
    #[cfg(target_os = "android")]
    {
        let entries = platform::list_comic_tree(app, locator)?;
        let files = entries
            .iter()
            .map(|entry| ListedFile {
                path: entry.relative_path.clone(),
                size: entry.size,
                crc32: None,
                modified_ms: entry.modified_ms,
            })
            .collect::<Vec<_>>();
        let catalog = cbz::catalog_from_folder_entries(
            &files,
            fallback_title,
            |path| read_android_text(app, locator, path),
            |path| {
                let mut file = platform::open_comic_tree_file(app, locator, path)?;
                cbz::chapter_archive_from_file(&mut file)
            },
        )?;
        let cover_bytes = match catalog.cover_key.as_deref() {
            Some(key) => read_android_page(app, locator, key).ok(),
            None => None,
        };
        let file_size_bytes = files.iter().try_fold(0i64, |total, file| {
            total
                .checked_add(i64::try_from(file.size).unwrap_or(i64::MAX))
                .ok_or_else(|| {
                    "BOOK_RESOURCE_LIMIT_EXCEEDED: comic folder size overflow".to_string()
                })
        })?;
        let last_modified_ts = files.iter().map(|file| file.modified_ms).max().unwrap_or(0);
        let _ = entries;
        return Ok(LoadedComic {
            catalog,
            cover_bytes,
            file_size_bytes,
            last_modified_ts,
        });
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, locator, fallback_title);
        Err("VALIDATION_ERROR: comic folder URI is only valid on Android".into())
    }
}

#[cfg(target_os = "android")]
fn read_android_text<R: Runtime>(
    app: &AppHandle<R>,
    locator: &str,
    path: &str,
) -> Result<Option<String>, String> {
    match read_android_page(app, locator, path) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if error.starts_with("BOOK_RESOURCE_NOT_FOUND:") => Ok(None),
        Err(error) => Err(error),
    }
}

fn read_android_page<R: Runtime>(
    app: &AppHandle<R>,
    locator: &str,
    key: &str,
) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "android")]
    {
        if let Some((archive, inner)) = cbz::split_archive_key(key) {
            let mut file = platform::open_comic_tree_file(app, locator, archive)?;
            return cbz::read_comic_image_from_zip(&mut file, inner);
        }
        let mut file = platform::open_comic_tree_file(app, locator, key)?;
        const MAX_PAGE_BYTES: u64 = 50 * 1024 * 1024;
        if file
            .metadata()
            .is_ok_and(|metadata| metadata.len() > MAX_PAGE_BYTES)
        {
            return Err(format!(
                "BOOK_RESOURCE_LIMIT_EXCEEDED: comic entry exceeds {MAX_PAGE_BYTES} bytes"
            ));
        }
        let mut body = Vec::new();
        use std::io::Read;
        file.take(MAX_PAGE_BYTES.saturating_add(1))
            .read_to_end(&mut body)
            .map_err(|_| "BOOK_PARSE_FAILED: comic page cannot be read".to_string())?;
        if body.len() as u64 > MAX_PAGE_BYTES {
            return Err(format!(
                "BOOK_RESOURCE_LIMIT_EXCEEDED: comic entry exceeds {MAX_PAGE_BYTES} bytes"
            ));
        }
        Ok(body)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, locator, key);
        Err("BOOK_SOURCE_UNAVAILABLE: comic folder is unavailable".into())
    }
}

fn outline_from(catalog: &ComicCatalog, prefs: &EffectivePrefs) -> ComicOutline {
    ComicOutline {
        content_revision: catalog.content_revision.clone(),
        reading_direction: prefs.reading_direction.clone(),
        metadata_direction: catalog.reading_direction.clone(),
        direction_override: prefs.direction_override.clone(),
        page_layout: prefs.page_layout.clone(),
        chapters: catalog
            .chapters
            .iter()
            .map(|chapter| ComicChapterInfo {
                title: chapter.title.clone(),
                number_label: chapter.number_label.clone(),
                page_start: chapter.page_start,
                page_count: chapter.page_count,
            })
            .collect(),
        pages: catalog
            .pages
            .iter()
            .enumerate()
            .map(|(index, page)| ComicPageInfo {
                index: index as u32,
                key: page.key.clone(),
                chapter_index: page.chapter_index,
                entry_crc32: page.crc32,
            })
            .collect(),
    }
}

struct EffectivePrefs {
    reading_direction: String,
    direction_override: Option<String>,
    page_layout: String,
}

fn stored_prefs(db: &Mutex<Connection>, book_id: &str) -> Result<EffectivePrefs, String> {
    let conn = lock(db)?;
    let (global_direction, global_layout) = repository::global_fixed_page_prefs(&conn)
        .map_err(|_| "INTERNAL_ERROR: fixed page settings query failed".to_string())?;
    let book_prefs = repository::book_fixed_page_prefs(&conn, book_id)
        .map_err(|_| "INTERNAL_ERROR: fixed page settings query failed".to_string())?;
    let direction_override = book_prefs
        .as_ref()
        .and_then(|prefs| prefs.reading_direction.clone());
    let layout_override = book_prefs
        .as_ref()
        .and_then(|prefs| prefs.page_layout.clone());
    let page_layout = layout_override
        .as_deref()
        .filter(|layout| *layout == "single" || *layout == "continuous_vertical")
        .or(usable_layout(&global_layout))
        .unwrap_or("single")
        .to_string();
    let reading_direction = direction_override.clone().unwrap_or_else(|| {
        if global_direction == "rtl" {
            "rtl".to_string()
        } else {
            "ltr".to_string()
        }
    });
    Ok(EffectivePrefs {
        reading_direction,
        direction_override,
        page_layout,
    })
}

fn usable_layout(value: &str) -> Option<&str> {
    match value {
        "single" | "continuous_vertical" => Some(value),
        _ => None,
    }
}

/// 用户没有单独选方向时，用 ComicInfo。这个函数在 outline 里再盖一层。
fn apply_metadata_direction(outline: &mut ComicOutline) {
    if outline.direction_override.is_none() {
        if let Some(direction) = outline.metadata_direction.clone() {
            outline.reading_direction = direction;
        }
    }
}

fn load_cbz_book(db: &Mutex<Connection>, book_id: &str) -> Result<Book, String> {
    let conn = lock(db)?;
    let book = repository::find_book_by_id(&conn, book_id)
        .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?
        .ok_or_else(|| format!("BOOK_NOT_FOUND: no book with id {book_id}"))?;
    if !matches!(book.format, BookFormat::Cbz) {
        return Err("FORMAT_NOT_SUPPORTED: comic outline requires a CBZ book".into());
    }
    Ok(book)
}

fn find_recoverable_cbz(
    db: &Mutex<Connection>,
    loaded: &LoadedComic,
    package_id: Option<&str>,
) -> Result<Option<Book>, String> {
    let conn = lock(db)?;
    let recoverable = repository::list_recoverable_books(&conn)
        .map_err(|_| "INTERNAL_ERROR: db query failed".to_string())?;
    let mut matches = recoverable.into_iter().filter(|book| {
        matches!(book.format, BookFormat::Cbz)
            && comic_matches(
                book,
                loaded.file_size_bytes,
                loaded.last_modified_ts,
                package_id,
            )
    });
    let first = matches.next();
    if first.is_some() && matches.next().is_some() {
        return Err(
            "VALIDATION_ERROR: selected comic matches multiple missing books; use relocate".into(),
        );
    }
    Ok(first)
}

fn comic_matches(book: &Book, size: i64, modified: i64, package_id: Option<&str>) -> bool {
    if book.file_size_bytes > 0 && book.last_modified_ts > 0 && size > 0 && modified > 0 {
        return book.file_size_bytes == size && book.last_modified_ts == modified;
    }
    book.package_identifier
        .as_deref()
        .is_some_and(|old| package_id.is_some_and(|candidate| !old.is_empty() && old == candidate))
}

fn attach_series_and_tags(
    conn: &Connection,
    book_id: &str,
    catalog: &ComicCatalog,
    now: i64,
) -> Result<(), String> {
    if let Some(name) = catalog
        .series_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        let series_id = ensure_series(conn, name, now)?;
        catalog_repository::set_book_series(
            conn,
            &BookSeries {
                book_id: book_id.to_string(),
                series_id,
                volume_label: catalog.volume_label.clone(),
                sort_order: catalog.sort_order,
            },
        )
        .map_err(|_| "INTERNAL_ERROR: comic series assignment failed".to_string())?;
    } else {
        catalog_repository::clear_book_series(conn, book_id)
            .map_err(|_| "INTERNAL_ERROR: comic series assignment failed".to_string())?;
    }

    let mut tag_ids = Vec::new();
    for name in &catalog.tags {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 200 {
            continue;
        }
        tag_ids.push(ensure_tag(conn, name, now)?);
    }
    catalog_repository::replace_book_tags(conn, book_id, &tag_ids)
        .map_err(|_| "INTERNAL_ERROR: comic tag assignment failed".to_string())?;
    Ok(())
}

fn ensure_series(conn: &Connection, name: &str, now: i64) -> Result<String, String> {
    if let Some(id) = conn
        .query_row("SELECT id FROM series WHERE name = ?1", [name], |row| {
            row.get::<_, String>(0)
        })
        .optional()
        .map_err(|_| "INTERNAL_ERROR: series query failed".to_string())?
    {
        return Ok(id);
    }
    let series = crate::db::models::Series {
        id: uuid::Uuid::new_v4().to_string(),
        name: name.to_string(),
        created_at: now,
        updated_at: now,
    };
    catalog_repository::insert_series(conn, &series)
        .map_err(|_| "INTERNAL_ERROR: series insert failed".to_string())?;
    Ok(series.id)
}

fn ensure_tag(conn: &Connection, name: &str, now: i64) -> Result<String, String> {
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM tags WHERE name = ?1 COLLATE NOCASE LIMIT 1",
            [name],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|_| "INTERNAL_ERROR: tag query failed".to_string())?
    {
        return Ok(id);
    }
    let tag = Tag {
        id: uuid::Uuid::new_v4().to_string(),
        group_id: None,
        name: name.to_string(),
        color: "#2e6e67".to_string(),
        created_at: now,
        updated_at: now,
    };
    catalog_repository::insert_tag(conn, &tag)
        .map_err(|_| "INTERNAL_ERROR: tag insert failed".to_string())?;
    Ok(tag.id)
}

fn lock(db: &Mutex<Connection>) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
    db.lock()
        .map_err(|_| "INTERNAL_ERROR: db lock poisoned".to_string())
}

fn finish_outline(mut outline: ComicOutline) -> ComicOutline {
    apply_metadata_direction(&mut outline);
    outline
}
