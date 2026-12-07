//! CBZ / 纯图片 ZIP，以及同一种目录在文件夹里的读法。
//!
//! 漫画不走 EPUB 的重排。这里只做三件事：认出图片包、按话列出页面、按页把图片字节交出去。
//! 文件夹和 ZIP 都先变成同一份文件清单，再交给 `catalog` 排序。

mod catalog;
mod comicinfo;

use std::collections::HashMap;
use std::fs::File;
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::path::Path;

use zip::ZipArchive;

use super::capabilities::{
    FormatMetadata, MetadataProvider, ResourceContent, ResourceProvider, SearchContentProvider,
    SearchExtraction,
};
use super::epub::{MAX_COMPRESSION_RATIO, MAX_DECOMPRESSED_SIZE, MAX_ZIP_ENTRY_SIZE};
use super::zip_name::{decode_entry_name, decoded_entry_name};
use crate::source::ReadSeek;
pub(crate) use catalog::{
    build_comic_catalog, image_mime, is_chapter_archive_path, is_image_path, normalize_comic_path,
    split_archive_key, ArchiveChapter, CatalogOptions, ComicCatalog, ListedFile, MAX_COMIC_FILES,
};

const MAX_INNER_ARCHIVE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_COMICINFO_BYTES: u64 = 1024 * 1024;

pub struct CbzFormatHandler;

/// 选中的是一本漫画文件夹，而不是单个压缩包。
pub fn is_comic_folder_locator(locator: &str) -> bool {
    if crate::platform::is_android_tree_uri(locator) {
        return true;
    }
    Path::new(locator).is_dir()
}

impl MetadataProvider for CbzFormatHandler {
    fn parse_metadata(
        &self,
        reader: Box<dyn ReadSeek>,
        cover_cache: Option<(&Path, &str)>,
    ) -> Result<FormatMetadata, String> {
        let mut reader = reader;
        let catalog = catalog_from_zip(reader.as_mut(), "未命名漫画", true)?;
        let cover_cache_path = match (cover_cache, catalog.cover_key.as_deref()) {
            (Some((dir, book_id)), Some(key)) => {
                let _ = reader.seek(SeekFrom::Start(0));
                match read_comic_image_from_zip(reader.as_mut(), key) {
                    Ok(bytes) => write_cover_file(dir, book_id, key, &bytes).ok(),
                    Err(_) => None,
                }
            }
            _ => None,
        };
        Ok(FormatMetadata {
            title: catalog.title,
            authors: catalog.authors,
            package_identifier: Some(catalog.content_revision),
            cover_cache_path,
        })
    }
}

impl ResourceProvider for CbzFormatHandler {
    fn read_resource(
        &self,
        reader: Box<dyn ReadSeek>,
        entry_path: &str,
    ) -> Result<ResourceContent, String> {
        let mut reader = reader;
        let body = read_comic_image_from_zip(&mut *reader, entry_path)?;
        Ok(ResourceContent {
            body,
            mime: image_mime(entry_path).to_string(),
        })
    }
}

impl SearchContentProvider for CbzFormatHandler {
    fn extract_search_documents(
        &self,
        _reader: Box<dyn ReadSeek>,
        _cancelled: &mut dyn FnMut() -> bool,
    ) -> Result<SearchExtraction, String> {
        Err("FORMAT_NOT_SUPPORTED: CBZ comics have no text to search".into())
    }
}

/// 压缩包是不是一本漫画。不是就返回 Ok(None)，调用方继续拒绝通用 ZIP。
pub fn inspect_zip_reader(
    reader: &mut dyn ReadSeek,
    fallback_name: &str,
) -> Result<Option<ComicCatalog>, String> {
    let _ = reader.seek(SeekFrom::Start(0));
    match catalog_from_zip(reader, fallback_name, true) {
        Ok(catalog) => Ok(Some(catalog)),
        Err(error) if error.starts_with("FORMAT_NOT_SUPPORTED:") => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn catalog_from_zip(
    reader: &mut dyn ReadSeek,
    fallback_name: &str,
    strict_unknown_files: bool,
) -> Result<ComicCatalog, String> {
    let files = list_zip_entries(reader)?;
    // 先把 XML 和话包读进内存，避免排序时同时借用两次压缩包。
    let mut texts = HashMap::new();
    for file in &files {
        if is_comicinfo_file(&file.path) && !path_is_junk(&file.path) {
            if let Some(text) = read_zip_text(reader, &file.path)? {
                texts.insert(file.path.clone(), text);
            }
        }
    }
    let mut archives = HashMap::new();
    for file in &files {
        if is_chapter_archive_path(&file.path) && !path_is_junk(&file.path) {
            archives.insert(file.path.clone(), read_zip_chapter(reader, &file.path)?);
        }
    }
    let options = CatalogOptions {
        fallback_name: fallback_name.to_string(),
        strict_unknown_files,
        source_is_folder: false,
    };
    build_comic_catalog(
        &files,
        &options,
        |path| {
            Ok(texts
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(path))
                .map(|(_, value)| value.clone()))
        },
        |path| {
            archives
                .get(path)
                .cloned()
                .ok_or_else(|| format!("BOOK_PARSE_FAILED: missing chapter archive {path}"))
        },
    )
}

fn path_is_junk(path: &str) -> bool {
    path.split('/').any(|segment| {
        let lower = segment.to_ascii_lowercase();
        segment.starts_with('.') || lower == "__macosx" || lower.starts_with("._")
    })
}

fn is_comicinfo_file(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .unwrap_or(path)
        .eq_ignore_ascii_case("ComicInfo.xml")
}

pub fn catalog_from_folder_entries(
    files: &[ListedFile],
    fallback_name: &str,
    read_text: impl FnMut(&str) -> Result<Option<String>, String>,
    read_archive: impl FnMut(&str) -> Result<ArchiveChapter, String>,
) -> Result<ComicCatalog, String> {
    build_comic_catalog(
        &files,
        &CatalogOptions {
            fallback_name: fallback_name.to_string(),
            strict_unknown_files: false,
            source_is_folder: true,
        },
        read_text,
        read_archive,
    )
}

pub fn read_comic_image_from_zip(reader: &mut dyn ReadSeek, key: &str) -> Result<Vec<u8>, String> {
    let key = normalize_comic_path(key)?;
    let image_name = split_archive_key(&key)
        .map(|(_, inner)| inner)
        .unwrap_or(key.as_str());
    if !is_image_path(image_name) {
        return Err("VALIDATION_ERROR: comic page is not an image".into());
    }
    if let Some((archive, inner)) = split_archive_key(&key) {
        let bytes = read_zip_bytes(reader, archive, MAX_INNER_ARCHIVE_BYTES)?;
        return read_zip_bytes(&mut Cursor::new(bytes), inner, MAX_ZIP_ENTRY_SIZE);
    }
    read_zip_bytes(reader, &key, MAX_ZIP_ENTRY_SIZE)
}

pub fn list_zip_entries(reader: &mut dyn ReadSeek) -> Result<Vec<ListedFile>, String> {
    reader
        .seek(SeekFrom::Start(0))
        .map_err(|_| "BOOK_PARSE_FAILED: comic archive cannot be rewound".to_string())?;
    let mut archive = ZipArchive::new(reader)
        .map_err(|_| "BOOK_PARSE_FAILED: comic archive cannot be opened".to_string())?;
    if archive.len() > MAX_COMIC_FILES {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic archive has {} entries",
            archive.len()
        ));
    }
    let mut total = 0u64;
    let mut files = Vec::new();
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| "BOOK_PARSE_FAILED: comic archive entry cannot be read".to_string())?;
        let name = decode_entry_name(&entry);
        if name.ends_with('/') || name.ends_with('\\') {
            continue;
        }
        validate_entry_ratio(entry.size(), entry.compressed_size(), &name)?;
        total = total.checked_add(entry.size()).ok_or_else(|| {
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic archive size overflow".to_string()
        })?;
        if total > MAX_DECOMPRESSED_SIZE {
            return Err(format!(
                "BOOK_RESOURCE_LIMIT_EXCEEDED: declared comic size exceeds {MAX_DECOMPRESSED_SIZE} bytes"
            ));
        }
        let path = match normalize_comic_path(&name) {
            Ok(path) => path,
            Err(error) => return Err(error),
        };
        files.push(ListedFile {
            path,
            size: entry.size(),
            crc32: Some(entry.crc32()),
            modified_ms: 0,
        });
    }
    Ok(files)
}

fn read_zip_chapter(reader: &mut dyn ReadSeek, path: &str) -> Result<ArchiveChapter, String> {
    let bytes = read_zip_bytes(reader, path, MAX_INNER_ARCHIVE_BYTES)?;
    let mut cursor = Cursor::new(bytes);
    let files = list_zip_entries(&mut cursor)?;
    let comicinfo_xml = read_zip_text(&mut cursor, "ComicInfo.xml")?;
    if comicinfo_xml.is_none() {
        if let Some(nested) = files.iter().find(|file| {
            file.path
                .rsplit('/')
                .next()
                .unwrap_or(file.path.as_str())
                .eq_ignore_ascii_case("ComicInfo.xml")
        }) {
            let nested_path = nested.path.clone();
            return Ok(ArchiveChapter {
                comicinfo_xml: read_zip_text(&mut cursor, &nested_path)?,
                files,
            });
        }
    }
    Ok(ArchiveChapter {
        files,
        comicinfo_xml,
    })
}

fn read_zip_text(reader: &mut dyn ReadSeek, path: &str) -> Result<Option<String>, String> {
    match read_zip_bytes(reader, path, MAX_COMICINFO_BYTES) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if error.starts_with("BOOK_RESOURCE_NOT_FOUND:") => Ok(None),
        Err(error) => Err(error),
    }
}

fn read_zip_bytes(reader: &mut dyn ReadSeek, path: &str, max_size: u64) -> Result<Vec<u8>, String> {
    let want = normalize_comic_path(path)?;
    reader
        .seek(SeekFrom::Start(0))
        .map_err(|_| "BOOK_PARSE_FAILED: comic archive cannot be rewound".to_string())?;
    let mut archive = ZipArchive::new(reader)
        .map_err(|_| "BOOK_PARSE_FAILED: comic archive cannot be opened".to_string())?;
    let mut found = None;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| "BOOK_PARSE_FAILED: comic archive entry cannot be read".to_string())?;
        let name = decoded_entry_name(&entry);
        if name.ends_with('/') {
            continue;
        }
        // 新解码名和 zip 自己的旧名字都要能取到，已存的页面 key 才不会失效。
        if entry_path_matches(&name, &want) || entry_path_matches(entry.name(), &want) {
            found = Some(index);
            break;
        }
    }
    let Some(index) = found else {
        return Err(format!("BOOK_RESOURCE_NOT_FOUND: comic page '{want}'"));
    };
    let mut entry = archive
        .by_index(index)
        .map_err(|_| "BOOK_PARSE_FAILED: comic archive entry cannot be read".to_string())?;
    validate_entry_ratio(entry.size(), entry.compressed_size(), &want)?;
    if entry.size() > max_size {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic entry exceeds {max_size} bytes"
        ));
    }
    let mut body = Vec::new();
    let mut limited = (&mut entry).take(max_size.saturating_add(1));
    std::io::copy(&mut limited, &mut body)
        .map_err(|_| "BOOK_PARSE_FAILED: comic entry cannot be read".to_string())?;
    if body.len() as u64 > max_size {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic entry exceeds {max_size} bytes"
        ));
    }
    Ok(body)
}

fn entry_path_matches(name: &str, want: &str) -> bool {
    matches!(normalize_comic_path(name), Ok(normalized) if normalized == want)
}

fn validate_entry_ratio(size: u64, compressed: u64, name: &str) -> Result<(), String> {
    if size == 0 {
        return Ok(());
    }
    if compressed == 0 || size > compressed.saturating_mul(MAX_COMPRESSION_RATIO) {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic entry '{name}' exceeds the compression ratio limit"
        ));
    }
    Ok(())
}

pub fn write_cover_file(
    cover_cache_dir: &Path,
    book_id: &str,
    source_name: &str,
    cover_bytes: &[u8],
) -> Result<String, String> {
    std::fs::create_dir_all(cover_cache_dir)
        .map_err(|_| "BOOK_PARSE_FAILED: cover cache directory cannot be created".to_string())?;
    let extension = extension_of(source_name);
    let token = uuid::Uuid::new_v4();
    let candidate = cover_cache_dir.join(format!("{book_id}-{token}.{extension}"));
    let temporary = cover_cache_dir.join(format!(".{book_id}-{token}.{extension}.tmp"));
    let write_result = (|| -> Result<(), String> {
        let mut file = std::fs::File::create(&temporary)
            .map_err(|_| "BOOK_PARSE_FAILED: cover cache write failed".to_string())?;
        file.write_all(cover_bytes)
            .map_err(|_| "BOOK_PARSE_FAILED: cover cache write failed".to_string())?;
        file.flush()
            .map_err(|_| "BOOK_PARSE_FAILED: cover cache write failed".to_string())?;
        std::fs::rename(&temporary, &candidate)
            .map_err(|_| "BOOK_PARSE_FAILED: cover cache write failed".to_string())?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(candidate.to_string_lossy().to_string())
}

fn extension_of(path: &str) -> String {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((_, ext)) => {
            let lower = ext.to_ascii_lowercase();
            match lower.as_str() {
                "jpg" | "jpeg" | "png" | "gif" | "webp" => lower,
                _ => "jpg".to_string(),
            }
        }
        None => "jpg".to_string(),
    }
}

/// 桌面文件夹：列出图片和话包，不跟随跑到文件夹外面的符号链接。
pub fn list_directory_files(root: &Path) -> Result<Vec<ListedFile>, String> {
    let root = root
        .canonicalize()
        .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: comic folder cannot be opened".to_string())?;
    if !root.is_dir() {
        return Err("BOOK_SOURCE_UNAVAILABLE: comic folder cannot be opened".into());
    }
    let mut files = Vec::new();
    walk_directory(&root, &root, String::new(), 0, &mut files)?;
    Ok(files)
}

fn walk_directory(
    root: &Path,
    dir: &Path,
    prefix: String,
    depth: usize,
    files: &mut Vec<ListedFile>,
) -> Result<(), String> {
    if depth > 6 || files.len() > MAX_COMIC_FILES {
        return Err("BOOK_RESOURCE_LIMIT_EXCEEDED: comic folder is too deep or too large".into());
    }
    let entries = std::fs::read_dir(dir)
        .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: comic folder cannot be read".to_string())?;
    for entry in entries {
        let entry = entry
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: comic folder cannot be read".to_string())?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.is_empty() || name.contains(['/', '\\']) {
            continue;
        }
        let relative = if prefix.is_empty() {
            name.to_string()
        } else {
            format!("{prefix}/{name}")
        };
        let path = entry.path();
        let canon = match path.canonicalize() {
            Ok(path) => path,
            Err(_) => continue,
        };
        if !canon.starts_with(root) {
            return Err("VALIDATION_ERROR: comic folder path is not safe".into());
        }
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if metadata.is_dir() {
            walk_directory(root, &canon, relative, depth + 1, files)?;
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        let modified_ms = metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or(0);
        files.push(ListedFile {
            path: relative,
            size: metadata.len(),
            crc32: None,
            modified_ms,
        });
        if files.len() > MAX_COMIC_FILES {
            return Err("BOOK_RESOURCE_LIMIT_EXCEEDED: comic folder has too many files".into());
        }
    }
    Ok(())
}

pub fn open_directory_file(root: &Path, relative: &str) -> Result<File, String> {
    let root = root
        .canonicalize()
        .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: comic folder cannot be opened".to_string())?;
    let relative = normalize_comic_path(relative)?;
    let mut target = root.clone();
    for segment in relative.split('/') {
        target.push(segment);
    }
    let target = target
        .canonicalize()
        .map_err(|_| format!("BOOK_RESOURCE_NOT_FOUND: comic page '{relative}'"))?;
    if !target.starts_with(&root) || !target.is_file() {
        return Err("VALIDATION_ERROR: comic folder path is not safe".into());
    }
    File::open(target).map_err(|_| format!("BOOK_RESOURCE_NOT_FOUND: comic page '{relative}'"))
}

pub fn read_directory_bytes(root: &Path, relative: &str, max_size: u64) -> Result<Vec<u8>, String> {
    let file = open_directory_file(root, relative)?;
    let metadata = file
        .metadata()
        .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: comic page cannot be read".to_string())?;
    if metadata.len() > max_size {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic entry exceeds {max_size} bytes"
        ));
    }
    let mut body = Vec::new();
    file.take(max_size.saturating_add(1))
        .read_to_end(&mut body)
        .map_err(|_| "BOOK_PARSE_FAILED: comic page cannot be read".to_string())?;
    if body.len() as u64 > max_size {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic entry exceeds {max_size} bytes"
        ));
    }
    Ok(body)
}

pub fn read_folder_image(root: &Path, key: &str) -> Result<Vec<u8>, String> {
    let key = normalize_comic_path(key)?;
    if let Some((archive, inner)) = split_archive_key(&key) {
        if open_directory_file(root, archive).is_ok() {
            let mut file = open_directory_file(root, archive)?;
            return read_comic_image_from_zip(&mut file, inner);
        }
    }
    if !is_image_path(&key) {
        return Err("VALIDATION_ERROR: comic page is not an image".into());
    }
    read_directory_bytes(root, &key, MAX_ZIP_ENTRY_SIZE)
}

pub fn folder_display_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("未命名漫画")
        .to_string()
}

pub fn load_folder_catalog(root: &Path) -> Result<ComicCatalog, String> {
    let entries = list_directory_files(root)?;
    let fallback = folder_display_name(root);
    catalog_from_folder_entries(
        &entries,
        &fallback,
        |path| match read_directory_bytes(root, path, MAX_COMICINFO_BYTES) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(error) if error.starts_with("BOOK_RESOURCE_NOT_FOUND:") => Ok(None),
            Err(error) => Err(error),
        },
        |path| {
            let mut file = open_directory_file(root, path)?;
            chapter_archive_from_file(&mut file)
        },
    )
}

fn read_first_comicinfo(
    reader: &mut dyn ReadSeek,
    files: &[ListedFile],
) -> Result<Option<String>, String> {
    let mut paths = files
        .iter()
        .filter(|file| {
            file.path
                .rsplit('/')
                .next()
                .unwrap_or(file.path.as_str())
                .eq_ignore_ascii_case("ComicInfo.xml")
        })
        .map(|file| file.path.clone())
        .collect::<Vec<_>>();
    paths.sort_by_key(|path| path.matches('/').count());
    if let Some(path) = paths.first() {
        return read_zip_text(reader, path);
    }
    Ok(None)
}

/// 话包已经是打开的文件时，不要再按外层 ZIP 的内部路径去找它。
pub fn chapter_archive_from_file(file: &mut File) -> Result<ArchiveChapter, String> {
    let files = list_zip_entries(file)?;
    let comicinfo_xml = read_first_comicinfo(file, &files)?;
    Ok(ArchiveChapter {
        files,
        comicinfo_xml,
    })
}

pub fn folder_identity(root: &Path) -> Result<(i64, i64), String> {
    let entries = list_directory_files(root)?;
    let size = entries.iter().try_fold(0i64, |total, entry| {
        total
            .checked_add(i64::try_from(entry.size).unwrap_or(i64::MAX))
            .ok_or_else(|| "BOOK_RESOURCE_LIMIT_EXCEEDED: comic folder size overflow".to_string())
    })?;
    let modified = entries
        .iter()
        .map(|entry| entry.modified_ms)
        .max()
        .unwrap_or(0);
    Ok((size.max(0), modified.max(0)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::formats::zip_name::test_support::zip_with_raw_names;
    use std::io::Write;

    fn zip_with(files: &[(&str, &[u8])]) -> Vec<u8> {
        let cursor = Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let opts =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, bytes) in files {
            writer.start_file(*name, opts).expect("start");
            writer.write_all(bytes).expect("write");
        }
        writer.finish().expect("finish").into_inner()
    }

    #[test]
    fn zip_slip_and_image_order_and_comicinfo() {
        let xml = "<ComicInfo><Series>海贼王</Series><Number>1</Number><Title>开端</Title><Manga>Yes</Manga></ComicInfo>".as_bytes();
        let bytes = zip_with(&[("../secret.jpg", b"nope")]);
        let error = catalog_from_zip(&mut Cursor::new(bytes), "x", true).expect_err("slip");
        assert!(error.starts_with("VALIDATION_ERROR:"), "{error}");

        let bytes = zip_with(&[
            ("ComicInfo.xml", xml),
            ("10.jpg", b"ten"),
            ("2.jpg", b"two"),
            ("__MACOSX/._2.jpg", b"junk"),
        ]);
        let catalog = catalog_from_zip(&mut Cursor::new(bytes), "file", true).expect("catalog");
        assert_eq!(catalog.title, "海贼王 1 开端");
        assert_eq!(catalog.reading_direction.as_deref(), Some("rtl"));
        assert_eq!(catalog.pages[0].key, "2.jpg");
        assert_eq!(catalog.pages[1].key, "10.jpg");
        let image =
            read_comic_image_from_zip(&mut Cursor::new(zip_with(&[("2.jpg", b"two")])), "2.jpg")
                .expect("page");
        assert_eq!(image, b"two");
    }

    #[test]
    fn folder_chapters_match_mihon_layout() {
        let root = std::env::temp_dir().join(format!("epubstart-comic-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("Chapter 10")).expect("dir");
        std::fs::create_dir_all(root.join("Chapter 2")).expect("dir");
        std::fs::write(root.join("cover.png"), b"cover").expect("cover");
        std::fs::write(
            root.join("ComicInfo.xml"),
            r#"<ComicInfo><Series>本地漫画</Series><Writer>作者</Writer><Genre>奇幻</Genre><Manga>YesAndRightToLeft</Manga></ComicInfo>"#,
        )
        .expect("xml");
        std::fs::write(root.join("Chapter 10").join("01.jpg"), b"ten").expect("img");
        std::fs::write(root.join("Chapter 2").join("01.jpg"), b"two").expect("img");
        let chapter_zip = zip_with(&[("1.jpg", b"zip-page")]);
        std::fs::write(root.join("Chapter 3.cbz"), chapter_zip).expect("cbz");

        let catalog = load_folder_catalog(&root).expect("folder");
        assert_eq!(catalog.title, "本地漫画");
        assert_eq!(catalog.authors, vec!["作者".to_string()]);
        assert_eq!(catalog.tags, vec!["奇幻".to_string()]);
        assert_eq!(catalog.reading_direction.as_deref(), Some("rtl"));
        assert_eq!(catalog.cover_key.as_deref(), Some("cover.png"));
        let titles = catalog
            .chapters
            .iter()
            .map(|chapter| chapter.title.as_str())
            .collect::<Vec<_>>();
        assert_eq!(titles, vec!["Chapter 2", "Chapter 3", "Chapter 10"]);
        assert_eq!(catalog.pages[1].key, "Chapter 3.cbz/1.jpg");
        let page = read_folder_image(&root, "Chapter 3.cbz/1.jpg").expect("inner");
        assert_eq!(page, b"zip-page");
        let escaped = open_directory_file(&root, "../secret.jpg");
        assert!(escaped.is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn gbk_entry_names_list_and_read_as_chinese_paths() {
        let (gbk_name, _, _) = encoding_rs::GB18030.encode("第一话/01.jpg");
        let bytes = zip_with_raw_names(&[(gbk_name.as_ref(), false, b"page-one")]);

        let files = list_zip_entries(&mut Cursor::new(bytes.clone())).expect("list");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "第一话/01.jpg");

        let catalog =
            catalog_from_zip(&mut Cursor::new(bytes.clone()), "file", true).expect("catalog");
        assert_eq!(catalog.pages[0].key, "第一话/01.jpg");

        let page =
            read_comic_image_from_zip(&mut Cursor::new(bytes), "第一话/01.jpg").expect("page");
        assert_eq!(page, b"page-one");
    }
}
