//! 把「一叠文件」整理成 Mihon 本地库那种漫画目录。
//!
//! 这里不打开磁盘。调用方先列出文件（ZIP 条目或文件夹），再把结果交进来。
//! 这样格式判断、章节顺序和路径安全都可以不依赖界面单独测试。
//!
//! 支持的布局（选中的那一层是根）：
//! - 根上直接是图片：一整话
//! - 子文件夹里是图片：每个文件夹一话（`卷/话/001.jpg` 也算一话）
//! - 根或子层上的 `.cbz` / `.zip`：每一包是一话
//! - 根上的 `cover.jpg`（png/webp/gif 等同理）只做封面，不进正文
//! - `ComicInfo.xml` 提供系列名、话数和从右向左

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use super::comicinfo::{parse_comicinfo, ComicInfo};
use crate::formats::txt::sha256::Sha256;

pub const MAX_COMIC_FILES: usize = 20_000;
pub const MAX_COMIC_PAGES: usize = 20_000;
const MAX_PATH_CHARS: usize = 1_024;

/// Mihon 本地源常见图片。浏览器打不开的格式仍会列出来，阅读时由页面自己显示失败。
const IMAGE_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "jpe", "png", "gif", "webp", "avif", "heif", "heic", "jxl",
];

/// 这些文件经常跟在漫画旁边，但不是页面，也不该让整包导入失败。
const SIDECAR_EXTENSIONS: &[&str] = &[
    "txt", "nfo", "xml", "json", "html", "htm", "md", "sfv", "db", "url", "ini",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedFile {
    pub path: String,
    pub size: u64,
    pub crc32: Option<u32>,
    pub modified_ms: i64,
}

/// 一话如果本身是 CBZ/ZIP，调用方打开后把里面的文件和 ComicInfo 交回来。
#[derive(Debug, Clone, Default)]
pub struct ArchiveChapter {
    pub files: Vec<ListedFile>,
    pub comicinfo_xml: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CatalogOptions {
    pub fallback_name: String,
    /// 压缩包里如果混进 PDF/EPUB 这类非漫画文件，就拒绝整包。
    /// 文件夹里的杂文件只跳过，避免一本本地漫画因为旁边有个说明文件就导不进来。
    pub strict_unknown_files: bool,
    pub source_is_folder: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComicPage {
    pub key: String,
    pub size: u64,
    pub crc32: Option<u32>,
    pub modified_ms: i64,
    pub chapter_index: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComicChapter {
    pub title: String,
    pub number_label: Option<String>,
    pub page_start: u32,
    pub page_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComicCatalog {
    pub title: String,
    pub authors: Vec<String>,
    pub series_name: Option<String>,
    pub volume_label: String,
    pub sort_order: i64,
    pub tags: Vec<String>,
    pub reading_direction: Option<String>,
    pub content_revision: String,
    pub chapters: Vec<ComicChapter>,
    pub pages: Vec<ComicPage>,
    /// 封面文件。可能是根目录的 cover.jpg，也可能是第一页。
    pub cover_key: Option<String>,
}

#[derive(Debug)]
struct ChapterDraft {
    sort_name: String,
    title: String,
    number: Option<f64>,
    number_label: Option<String>,
    pages: Vec<PageDraft>,
    info: ComicInfo,
}

#[derive(Debug)]
struct PageDraft {
    key: String,
    size: u64,
    crc32: Option<u32>,
    modified_ms: i64,
    sort_name: String,
}

/// 规范化 ZIP 或文件夹里的相对路径。`..`、绝对路径和空名字直接拒绝。
pub fn normalize_comic_path(raw: &str) -> Result<String, String> {
    let replaced = raw.replace('\\', "/");
    if replaced.chars().count() > MAX_PATH_CHARS {
        return Err("VALIDATION_ERROR: comic path is too long".into());
    }
    if replaced.contains('\0') {
        return Err("VALIDATION_ERROR: comic path is not safe".into());
    }
    let mut segments = Vec::new();
    for segment in replaced.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || segment.contains(':') {
            return Err("VALIDATION_ERROR: comic path is not safe".into());
        }
        segments.push(segment);
    }
    if segments.is_empty() {
        return Err("VALIDATION_ERROR: comic path is not safe".into());
    }
    Ok(segments.join("/"))
}

/// `Chapter 1.cbz/001.jpg` 这种键：前半是话包，后半是包里的图片。
pub fn split_archive_key(key: &str) -> Option<(&str, &str)> {
    let lower = key.to_ascii_lowercase();
    let mut at: Option<usize> = None;
    for marker in [".cbz/", ".zip/"] {
        if let Some(index) = lower.find(marker) {
            at = Some(at.map(|current| current.min(index)).unwrap_or(index));
        }
    }
    let index = at?;
    let archive = &key[..index + 4];
    let inner = &key[index + 5..];
    if archive.is_empty() || inner.is_empty() {
        None
    } else {
        Some((archive, inner))
    }
}

pub fn build_comic_catalog(
    input: &[ListedFile],
    options: &CatalogOptions,
    mut read_text: impl FnMut(&str) -> Result<Option<String>, String>,
    mut read_archive: impl FnMut(&str) -> Result<ArchiveChapter, String>,
) -> Result<ComicCatalog, String> {
    let files = normalize_listing(input)?;
    if files.len() > MAX_COMIC_FILES {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic contains {} files",
            files.len()
        ));
    }

    let mut unknown = Vec::new();
    let mut images = Vec::new();
    let mut archives = Vec::new();
    let mut root_cover: Option<String> = None;
    let mut root_info_path: Option<String> = None;

    for file in &files {
        if is_junk_path(&file.path) {
            continue;
        }
        if is_comicinfo_path(&file.path) && !file.path.contains('/') {
            root_info_path = Some(file.path.clone());
            continue;
        }
        if is_cover_path(&file.path) && !file.path.contains('/') {
            root_cover = Some(file.path.clone());
            continue;
        }
        if is_image_path(&file.path) {
            images.push(file.clone());
            continue;
        }
        if is_chapter_archive_path(&file.path) {
            archives.push(file.clone());
            continue;
        }
        if is_comicinfo_path(&file.path) || is_sidecar_path(&file.path) {
            continue;
        }
        unknown.push(file.path.clone());
    }

    if options.strict_unknown_files && !unknown.is_empty() {
        return Err(format!(
            "FORMAT_NOT_SUPPORTED: ZIP is not an image comic (found {})",
            unknown[0]
        ));
    }

    let mut groups: BTreeMap<String, Vec<ListedFile>> = BTreeMap::new();
    for image in images {
        groups
            .entry(parent_path(&image.path).to_string())
            .or_default()
            .push(image);
    }
    let has_real_chapters = groups.keys().any(|dir| !dir.is_empty()) || !archives.is_empty();
    if has_real_chapters {
        groups.remove("");
    }

    let mut drafts = Vec::new();
    for (dir, mut dir_images) in groups {
        dir_images.sort_by(|left, right| cmp_natural(&left.path, &right.path));
        let sort_name = if dir.is_empty() {
            options.fallback_name.clone()
        } else {
            dir.clone()
        };
        let info = chapter_info(&dir, &files, &mut read_text)?;
        let number_label = info.number.clone();
        let number = info.number_value().or_else(|| last_number(&sort_name));
        let title = chapter_title(&sort_name, &info);
        let pages = dir_images
            .into_iter()
            .map(|image| PageDraft {
                sort_name: image.path.clone(),
                key: image.path.clone(),
                size: image.size,
                crc32: image.crc32,
                modified_ms: image.modified_ms,
            })
            .collect();
        drafts.push(ChapterDraft {
            sort_name,
            title,
            number,
            number_label,
            pages,
            info,
        });
    }

    for archive in archives {
        let nested = read_archive(&archive.path)?;
        let info = parse_optional(nested.comicinfo_xml.as_deref());
        let sort_name = strip_archive_extension(&archive.path);
        let number_label = info.number.clone();
        let number = info.number_value().or_else(|| last_number(&sort_name));
        let title = chapter_title(&file_stem(&sort_name), &info);
        let mut pages = Vec::new();
        for inner in nested.files {
            let inner_path = normalize_comic_path(&inner.path)?;
            // 话包里面的 cover.jpg 仍是这一话的页面，只有整本根上的 cover 才单独拿去当封面。
            if is_junk_path(&inner_path) || !is_image_path(&inner_path) {
                continue;
            }
            pages.push(PageDraft {
                sort_name: inner_path.clone(),
                key: format!("{}/{}", archive.path, inner_path),
                size: inner.size,
                crc32: inner.crc32,
                modified_ms: archive.modified_ms,
            });
        }
        pages.sort_by(|left, right| cmp_natural(&left.sort_name, &right.sort_name));
        if pages.is_empty() {
            return Err(format!(
                "BOOK_PARSE_FAILED: chapter archive '{}' has no images",
                file_name(&archive.path)
            ));
        }
        drafts.push(ChapterDraft {
            sort_name,
            title,
            number,
            number_label,
            pages,
            info,
        });
    }

    drafts.sort_by(cmp_chapter);
    if drafts.is_empty() || drafts.iter().all(|chapter| chapter.pages.is_empty()) {
        if options.strict_unknown_files {
            return Err("FORMAT_NOT_SUPPORTED: ZIP is not an image comic".into());
        }
        return Err("BOOK_PARSE_FAILED: comic has no readable pages".into());
    }
    if drafts.len() > MAX_COMIC_FILES {
        return Err("BOOK_RESOURCE_LIMIT_EXCEEDED: too many comic chapters".into());
    }

    let mut pages = Vec::new();
    let mut chapters = Vec::new();
    for (chapter_index, draft) in drafts.iter().enumerate() {
        let page_start = pages.len() as u32;
        for page in &draft.pages {
            pages.push(ComicPage {
                key: page.key.clone(),
                size: page.size,
                crc32: page.crc32,
                modified_ms: page.modified_ms,
                chapter_index: chapter_index as u32,
            });
        }
        chapters.push(ComicChapter {
            title: draft.title.clone(),
            number_label: draft.number_label.clone(),
            page_start,
            page_count: draft.pages.len() as u32,
        });
    }
    if pages.len() > MAX_COMIC_PAGES {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: comic has {} pages",
            pages.len()
        ));
    }
    if pages.is_empty() {
        return Err("BOOK_PARSE_FAILED: comic has no readable pages".into());
    }

    let cover_key = root_cover.or_else(|| pages.first().map(|page| page.key.clone()));
    let root_info = match root_info_path.as_deref() {
        Some(path) => parse_optional(read_text(path)?.as_deref()),
        None => ComicInfo::default(),
    };
    let book_info = if root_info.is_blank() && drafts.len() == 1 {
        drafts[0].info.clone()
    } else {
        root_info
    };
    let fallback = if options.fallback_name.trim().is_empty() {
        "未命名漫画".to_string()
    } else {
        limit_chars(options.fallback_name.trim(), 300)
    };
    let title = shelf_title(
        &book_info,
        &fallback,
        options.source_is_folder,
        chapters.len(),
    );
    let series_name = book_info
        .series
        .as_ref()
        .map(|name| limit_chars(name.trim(), 200))
        .filter(|name| !name.is_empty());
    let sort_order = if !options.source_is_folder && chapters.len() == 1 {
        book_info.number_value().map(number_to_sort).unwrap_or(0)
    } else {
        0
    };

    Ok(ComicCatalog {
        title,
        authors: book_info.authors(),
        series_name,
        volume_label: book_info
            .volume
            .as_deref()
            .map(|value| limit_chars(value.trim(), 200))
            .unwrap_or_default(),
        sort_order,
        tags: book_info.shelf_tags(),
        reading_direction: book_info
            .reading_direction
            .map(|direction| direction.as_str().to_string()),
        content_revision: revision_of(&pages),
        chapters,
        pages,
        cover_key,
    })
}

fn normalize_listing(input: &[ListedFile]) -> Result<Vec<ListedFile>, String> {
    let mut files = Vec::with_capacity(input.len());
    let mut seen = BTreeSet::new();
    for file in input {
        if file.path.ends_with('/') || file.path.ends_with('\\') {
            continue;
        }
        let path = normalize_comic_path(&file.path)?;
        if !seen.insert(path.clone()) {
            return Err(format!(
                "BOOK_PARSE_FAILED: comic has a duplicate path '{path}'"
            ));
        }
        files.push(ListedFile {
            path,
            size: file.size,
            crc32: file.crc32,
            modified_ms: file.modified_ms,
        });
    }
    Ok(files)
}

fn chapter_info(
    dir: &str,
    files: &[ListedFile],
    read_text: &mut impl FnMut(&str) -> Result<Option<String>, String>,
) -> Result<ComicInfo, String> {
    if dir.is_empty() {
        return Ok(ComicInfo::default());
    }
    let path = format!("{dir}/ComicInfo.xml");
    let has_file = files
        .iter()
        .any(|file| file.path.eq_ignore_ascii_case(&path));
    if !has_file {
        return Ok(ComicInfo::default());
    }
    Ok(parse_optional(read_text(&path)?.as_deref()))
}

fn parse_optional(xml: Option<&str>) -> ComicInfo {
    xml.map(parse_comicinfo).unwrap_or_default()
}

fn chapter_title(name: &str, info: &ComicInfo) -> String {
    if let Some(title) = info
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        return title.to_string();
    }
    if name.trim().is_empty() {
        "未命名".to_string()
    } else {
        name.trim().to_string()
    }
}

fn shelf_title(
    info: &ComicInfo,
    fallback: &str,
    source_is_folder: bool,
    chapters: usize,
) -> String {
    let series = info.series.as_deref().unwrap_or("").trim();
    let title = info.title.as_deref().unwrap_or("").trim();
    let number = info.number.as_deref().unwrap_or("").trim();
    if source_is_folder || chapters > 1 {
        if !series.is_empty() {
            return series.to_string();
        }
        if !title.is_empty() {
            return title.to_string();
        }
        return fallback.to_string();
    }
    if !series.is_empty()
        && (!number.is_empty() || (!title.is_empty() && !title.eq_ignore_ascii_case(series)))
    {
        let mut parts = vec![series.to_string()];
        if !number.is_empty() {
            parts.push(number.to_string());
        }
        if !title.is_empty() && !title.eq_ignore_ascii_case(series) {
            parts.push(title.to_string());
        }
        return parts.join(" ");
    }
    if !title.is_empty() {
        return title.to_string();
    }
    if !series.is_empty() {
        return series.to_string();
    }
    fallback.to_string()
}

fn number_to_sort(number: f64) -> i64 {
    if !number.is_finite() {
        return 0;
    }
    let scaled = (number * 1000.0).round();
    if scaled > i64::MAX as f64 || scaled < i64::MIN as f64 {
        0
    } else {
        scaled as i64
    }
}

fn revision_of(pages: &[ComicPage]) -> String {
    let mut ordered = pages.to_vec();
    ordered.sort_by(|left, right| left.key.cmp(&right.key));
    let mut hasher = Sha256::new();
    for page in ordered {
        let crc = page
            .crc32
            .map(|value| value.to_string())
            .unwrap_or_default();
        let line = format!(
            "{}\t{}\t{}\t{}\n",
            page.key, page.size, crc, page.modified_ms
        );
        hasher.update(line.as_bytes());
    }
    format!("cbz:{}", hasher.finalize_hex())
}

fn cmp_chapter(left: &ChapterDraft, right: &ChapterDraft) -> Ordering {
    match (left.number, right.number) {
        (Some(a), Some(b)) => {
            cmp_f64(a, b).then_with(|| cmp_natural(&left.sort_name, &right.sort_name))
        }
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => cmp_natural(&left.sort_name, &right.sort_name),
    }
}

/// 章节话数用 `total_cmp` 比：全序，不依赖上游是否给过 NaN。
/// `partial_cmp` 遇 NaN 返回 None，兜成 Equal 等于「NaN 和谁都一样」，
/// 比较失去传递性，排序结果会跟着输入顺序变。
fn cmp_f64(left: f64, right: f64) -> Ordering {
    left.total_cmp(&right)
}

fn cmp_natural(left: &str, right: &str) -> Ordering {
    let left_chunks = natural_chunks(left);
    let right_chunks = natural_chunks(right);
    let count = left_chunks.len().min(right_chunks.len());
    for index in 0..count {
        let order = match (&left_chunks[index], &right_chunks[index]) {
            (Chunk::Number(a), Chunk::Number(b)) => a.cmp(b),
            (Chunk::Text(a), Chunk::Text(b)) => a.cmp(b),
            (Chunk::Number(_), Chunk::Text(_)) => Ordering::Less,
            (Chunk::Text(_), Chunk::Number(_)) => Ordering::Greater,
        };
        if order != Ordering::Equal {
            return order;
        }
    }
    left_chunks.len().cmp(&right_chunks.len())
}

enum Chunk {
    Text(String),
    Number(u128),
}

fn natural_chunks(value: &str) -> Vec<Chunk> {
    let mut chunks = Vec::new();
    let mut text = String::new();
    let mut digits = String::new();
    let flush_text = |text: &mut String, chunks: &mut Vec<Chunk>| {
        if !text.is_empty() {
            chunks.push(Chunk::Text(text.to_lowercase()));
            text.clear();
        }
    };
    let flush_digits = |digits: &mut String, chunks: &mut Vec<Chunk>| {
        if digits.is_empty() {
            return;
        }
        if let Ok(number) = digits.parse::<u128>() {
            chunks.push(Chunk::Number(number));
        } else {
            chunks.push(Chunk::Text(digits.to_lowercase()));
        }
        digits.clear();
    };
    for ch in value.chars() {
        if ch.is_ascii_digit() {
            flush_text(&mut text, &mut chunks);
            digits.push(ch);
        } else {
            flush_digits(&mut digits, &mut chunks);
            text.push(ch);
        }
    }
    flush_text(&mut text, &mut chunks);
    flush_digits(&mut digits, &mut chunks);
    chunks
}

fn last_number(value: &str) -> Option<f64> {
    let chars: Vec<char> = value.chars().collect();
    let mut index = 0;
    let mut found = None;
    while index < chars.len() {
        if chars[index].is_ascii_digit() {
            let start = index;
            while index < chars.len() && chars[index].is_ascii_digit() {
                index += 1;
            }
            if index + 1 < chars.len() && chars[index] == '.' && chars[index + 1].is_ascii_digit() {
                index += 1;
                while index < chars.len() && chars[index].is_ascii_digit() {
                    index += 1;
                }
            }
            let token: String = chars[start..index].iter().collect();
            if let Some(number) = parse_finite(&token) {
                found = Some(number);
            }
        } else {
            index += 1;
        }
    }
    found
}

fn parse_finite(token: &str) -> Option<f64> {
    let number: f64 = token.parse().ok()?;
    if number.is_finite() {
        Some(number)
    } else {
        None
    }
}

fn parent_path(path: &str) -> &str {
    match path.rfind('/') {
        Some(index) => &path[..index],
        None => "",
    }
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn file_stem(path: &str) -> String {
    let name = file_name(path);
    match name.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem.to_string(),
        _ => name.to_string(),
    }
}

fn strip_archive_extension(path: &str) -> String {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".cbz") || lower.ends_with(".zip") {
        path[..path.len() - 4].to_string()
    } else {
        path.to_string()
    }
}

fn extension_lower(path: &str) -> Option<String> {
    let name = file_name(path);
    let (_, ext) = name.rsplit_once('.')?;
    if ext.is_empty() || ext.len() > 8 {
        None
    } else {
        Some(ext.to_ascii_lowercase())
    }
}

fn is_sidecar_path(path: &str) -> bool {
    extension_lower(path).is_some_and(|ext| SIDECAR_EXTENSIONS.iter().any(|item| *item == ext))
}

fn is_comicinfo_path(path: &str) -> bool {
    file_name(path).eq_ignore_ascii_case("ComicInfo.xml")
}

fn is_cover_path(path: &str) -> bool {
    let name = file_name(path);
    let Some((stem, _)) = name.rsplit_once('.') else {
        return false;
    };
    stem.eq_ignore_ascii_case("cover") && is_image_path(path)
}

fn is_junk_path(path: &str) -> bool {
    path.split('/').any(|segment| {
        let lower = segment.to_ascii_lowercase();
        segment.starts_with('.')
            || lower.starts_with("._")
            || lower == "__macosx"
            || lower == ".ds_store"
            || lower == "thumbs.db"
            || lower == "desktop.ini"
            || lower == ".nomedia"
    })
}

fn limit_chars(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

pub fn is_image_path(path: &str) -> bool {
    extension_lower(path).is_some_and(|ext| IMAGE_EXTENSIONS.iter().any(|item| *item == ext))
}

pub fn is_chapter_archive_path(path: &str) -> bool {
    extension_lower(path).is_some_and(|ext| ext == "zip" || ext == "cbz")
}

pub fn image_mime(path: &str) -> &'static str {
    match extension_lower(path).as_deref() {
        Some("png") => "image/png",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("heif" | "heic") => "image/heif",
        Some("jxl") => "image/jxl",
        _ => "image/jpeg",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn file(path: &str) -> ListedFile {
        ListedFile {
            path: path.to_string(),
            size: path.len() as u64,
            crc32: Some(path.len() as u32),
            modified_ms: 10,
        }
    }

    fn options(folder: bool) -> CatalogOptions {
        CatalogOptions {
            fallback_name: "示例漫画".into(),
            strict_unknown_files: !folder,
            source_is_folder: folder,
        }
    }

    fn build(
        files: &[ListedFile],
        folder: bool,
        xml: HashMap<String, String>,
        archives: HashMap<String, ArchiveChapter>,
    ) -> Result<ComicCatalog, String> {
        build_comic_catalog(
            files,
            &options(folder),
            |path| Ok(xml.get(path).cloned()),
            |path| {
                archives
                    .get(path)
                    .cloned()
                    .ok_or_else(|| format!("BOOK_PARSE_FAILED: missing archive {path}"))
            },
        )
    }

    #[test]
    fn rejects_parent_absolute_and_backslash_traversal() {
        assert!(normalize_comic_path("../secret.jpg").is_err());
        // 开头的斜杠只表示「压缩包内部的根」，会收成相对路径，不会拿去打开系统文件。
        assert_eq!(
            normalize_comic_path("/etc/passwd").expect("relative"),
            "etc/passwd"
        );
        assert!(normalize_comic_path("foo/../../x.jpg").is_err());
        assert!(normalize_comic_path("C:/Windows/a.jpg").is_err());
        assert_eq!(
            normalize_comic_path("ch/./001.jpg").expect("norm"),
            "ch/001.jpg"
        );
        assert_eq!(
            normalize_comic_path("ch\\001.jpg").expect("norm"),
            "ch/001.jpg"
        );
    }

    #[test]
    fn natural_order_puts_2_before_10_and_cover_is_not_a_page() {
        let files = vec![
            file("cover.jpg"),
            file("Chapter 10/01.jpg"),
            file("Chapter 2/01.png"),
            file("__MACOSX/Chapter 2/._01.png"),
            file(".hidden/skip.jpg"),
        ];
        let catalog = build(&files, true, HashMap::new(), HashMap::new()).expect("catalog");
        assert_eq!(catalog.chapters.len(), 2);
        assert_eq!(catalog.chapters[0].title, "Chapter 2");
        assert_eq!(catalog.chapters[1].title, "Chapter 10");
        assert_eq!(catalog.pages.len(), 2);
        assert_eq!(catalog.pages[0].key, "Chapter 2/01.png");
        assert_eq!(catalog.cover_key.as_deref(), Some("cover.jpg"));
        assert!(catalog.content_revision.starts_with("cbz:"));
    }

    #[test]
    fn comicinfo_number_overrides_filename_and_sets_rtl_series() {
        let mut xml = HashMap::new();
        xml.insert(
            "ComicInfo.xml".into(),
            "<ComicInfo><Series>海贼王</Series><Writer>尾田</Writer><Genre>Action</Genre><Manga>Yes</Manga></ComicInfo>".into(),
        );
        xml.insert(
            "Chapter 10/ComicInfo.xml".into(),
            "<ComicInfo><Number>2</Number><Title>真正的第二话</Title></ComicInfo>".into(),
        );
        let files = vec![
            file("ComicInfo.xml"),
            file("Chapter 10/01.jpg"),
            file("Chapter 10/ComicInfo.xml"),
            file("Chapter 3/01.jpg"),
        ];
        let catalog = build(&files, true, xml, HashMap::new()).expect("catalog");
        assert_eq!(catalog.title, "海贼王");
        assert_eq!(catalog.authors, vec!["尾田".to_string()]);
        assert_eq!(catalog.tags, vec!["Action".to_string()]);
        assert_eq!(catalog.reading_direction.as_deref(), Some("rtl"));
        assert_eq!(catalog.chapters[0].title, "真正的第二话");
        assert_eq!(catalog.chapters[0].number_label.as_deref(), Some("2"));
        assert_eq!(catalog.chapters[1].title, "Chapter 3");
    }

    #[test]
    fn flat_images_are_one_chapter_and_chapter_zip_expands() {
        let mut archives = HashMap::new();
        archives.insert(
            "Vol/Chapter 2.cbz".into(),
            ArchiveChapter {
                files: vec![file("10.jpg"), file("2.jpg"), file("notes.txt")],
                comicinfo_xml: Some("<ComicInfo><Number>2</Number></ComicInfo>".into()),
            },
        );
        let files = vec![file("001.jpg"), file("010.jpg"), file("Vol/Chapter 2.cbz")];
        let catalog = build(&files, true, HashMap::new(), archives).expect("catalog");
        // 有话包时，根上的散图按 Mihon 不单独成话。
        assert_eq!(catalog.pages.len(), 2);
        assert_eq!(catalog.pages[0].key, "Vol/Chapter 2.cbz/2.jpg");
        assert_eq!(catalog.pages[1].key, "Vol/Chapter 2.cbz/10.jpg");
        assert_eq!(
            split_archive_key(&catalog.pages[0].key),
            Some(("Vol/Chapter 2.cbz", "2.jpg"))
        );
    }

    #[test]
    fn single_cbz_uses_series_number_and_title() {
        let mut xml = HashMap::new();
        xml.insert(
            "ComicInfo.xml".into(),
            "<ComicInfo><Series>海贼王</Series><Title>浪漫黎明</Title><Number>1</Number><Manga>No</Manga></ComicInfo>".into(),
        );
        let files = vec![file("ComicInfo.xml"), file("002.jpg"), file("001.jpg")];
        let catalog = build(&files, false, xml, HashMap::new()).expect("catalog");
        assert_eq!(catalog.title, "海贼王 1 浪漫黎明");
        assert_eq!(catalog.reading_direction.as_deref(), Some("ltr"));
        assert_eq!(catalog.sort_order, 1000);
        assert_eq!(catalog.pages[0].key, "001.jpg");
        assert_eq!(catalog.pages[1].key, "002.jpg");
        assert_eq!(catalog.cover_key.as_deref(), Some("001.jpg"));
    }

    #[test]
    fn image_zip_with_sidecar_is_a_comic_but_pdf_mixture_is_not() {
        let with_note = vec![file("1.jpg"), file("readme.txt")];
        assert!(build(&with_note, false, HashMap::new(), HashMap::new()).is_ok());
        let with_pdf = vec![file("1.jpg"), file("book.pdf")];
        let error = build(&with_pdf, false, HashMap::new(), HashMap::new()).expect_err("reject");
        assert!(error.starts_with("FORMAT_NOT_SUPPORTED:"), "{error}");
    }

    #[test]
    fn text_only_zip_is_not_a_comic() {
        let error = build(&[file("readme.txt")], false, HashMap::new(), HashMap::new())
            .expect_err("reject");
        assert!(error.starts_with("FORMAT_NOT_SUPPORTED:"), "{error}");
    }

    #[test]
    fn volume_then_chapter_folder_stays_one_chapter_per_leaf() {
        let files = vec![
            file("Vol 1/Chapter 1/01.jpg"),
            file("Vol 1/Chapter 1/02.jpg"),
        ];
        let catalog = build(&files, true, HashMap::new(), HashMap::new()).expect("catalog");
        assert_eq!(catalog.chapters.len(), 1);
        assert_eq!(catalog.chapters[0].title, "Vol 1/Chapter 1");
        assert_eq!(catalog.pages.len(), 2);
    }

    /// 固定种子的 Fisher–Yates：让「打乱输入」可复现，不引入随机数依赖。
    fn shuffled(files: &[ListedFile], seed: u64) -> Vec<ListedFile> {
        let mut out = files.to_vec();
        let mut state = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        for index in (1..out.len()).rev() {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            let pick = (state >> 33) as usize % (index + 1);
            out.swap(index, pick);
        }
        out
    }

    fn draft(sort_name: &str, number: Option<f64>) -> ChapterDraft {
        ChapterDraft {
            sort_name: sort_name.to_string(),
            title: sort_name.to_string(),
            number,
            number_label: None,
            pages: Vec::new(),
            info: ComicInfo::default(),
        }
    }

    fn permutations(count: usize) -> Vec<Vec<usize>> {
        if count == 0 {
            return vec![Vec::new()];
        }
        let mut out = Vec::new();
        for shorter in permutations(count - 1) {
            for at in 0..=shorter.len() {
                let mut candidate = shorter.clone();
                candidate.insert(at, count - 1);
                out.push(candidate);
            }
        }
        out
    }

    fn sort_names(drafts: &[ChapterDraft]) -> Vec<&str> {
        drafts
            .iter()
            .map(|draft| draft.sort_name.as_str())
            .collect()
    }

    /// 解析侧目前产不出 NaN（见下一个测试），这里直接构造草稿，
    /// 证明比较器本身是全序：旧实现下这组输入会成环，结果跟着输入顺序变。
    #[test]
    fn chapter_sort_is_a_total_order_even_with_nan_numbers() {
        // 旧实现把 NaN 兜成 Equal，下面三话成环：1 < 2，
        // 2 与 NaN 落到名字「a < b」，1 与 NaN 落到名字「z > b」。
        let one = draft("z", Some(1.0));
        let two = draft("a", Some(2.0));
        let nan = draft("b", Some(f64::NAN));
        assert_eq!(cmp_chapter(&one, &two), Ordering::Less);
        assert_eq!(cmp_chapter(&two, &nan), Ordering::Less);
        assert_eq!(cmp_chapter(&one, &nan), Ordering::Less, "传递性");

        // 同号靠名字决胜、无号排最后、NaN 排在所有有限值之后。
        let spec: [(&str, Option<f64>); 5] = [
            ("z", Some(1.0)),
            ("a", Some(2.0)),
            ("m", Some(2.0)),
            ("b", Some(f64::NAN)),
            ("n", None),
        ];
        for order in permutations(spec.len()) {
            let mut drafts: Vec<ChapterDraft> = order
                .iter()
                .map(|index| draft(spec[*index].0, spec[*index].1))
                .collect();
            drafts.sort_by(cmp_chapter);
            assert_eq!(
                sort_names(&drafts),
                vec!["z", "a", "m", "b", "n"],
                "输入顺序 {order:?}"
            );
        }
    }

    /// C4 的前提：解析侧产不出 NaN，所以 cmp_f64 的全序是纯防御。
    #[test]
    fn non_finite_chapter_numbers_never_reach_the_sort() {
        for raw in ["NaN", "nan", "inf", "-inf", "infinity", "1e999", "-1e999"] {
            let info = parse_comicinfo(&format!("<ComicInfo><Number>{raw}</Number></ComicInfo>"));
            assert_eq!(
                info.number_value(),
                None,
                "ComicInfo <Number>{raw}</Number>"
            );
        }
        // 文件名侧只切数字和一个小数点；超长数字串解析成 inf 后同样被拒。
        assert_eq!(last_number(&"9".repeat(400)), None);
        assert_eq!(parse_finite("1.5"), Some(1.5));

        // 端到端：ComicInfo 写 NaN 的话回落到文件名里的数字，并按它排序。
        let mut xml = HashMap::new();
        xml.insert(
            "A Chapter 10/ComicInfo.xml".into(),
            "<ComicInfo><Number>NaN</Number></ComicInfo>".into(),
        );
        let files = vec![
            file("A Chapter 10/01.jpg"),
            file("A Chapter 10/ComicInfo.xml"),
            file("B Chapter 2/01.jpg"),
        ];
        let catalog = build(&files, true, xml, HashMap::new()).expect("catalog");
        assert_eq!(catalog.chapters[0].title, "B Chapter 2");
        assert_eq!(catalog.chapters[1].title, "A Chapter 10");
        assert_eq!(catalog.chapters[1].number_label.as_deref(), Some("NaN"));
    }

    /// 打乱输入顺序后，章节顺序和页序都不变：输入含同号、无号，以及 ComicInfo 写 NaN 的一话。
    /// 那一话的 NaN 在解析侧被拒掉、回落到文件名里的数字，所以进到比较器的都是有限值；
    /// 能抓旧比较器缺陷的是 chapter_sort_is_a_total_order_even_with_nan_numbers 的传递性断言。
    #[test]
    fn chapter_order_does_not_depend_on_input_order() {
        let mut xml = HashMap::new();
        xml.insert(
            "Vol 1/Chapter 2/ComicInfo.xml".into(),
            "<ComicInfo><Number>2</Number></ComicInfo>".into(),
        );
        xml.insert(
            "Vol 1/Chapter 5/ComicInfo.xml".into(),
            "<ComicInfo><Number>NaN</Number></ComicInfo>".into(),
        );
        let mut archives = HashMap::new();
        archives.insert(
            "Vol 2/Chapter 2.cbz".into(),
            ArchiveChapter {
                files: vec![file("01.jpg")],
                comicinfo_xml: Some("<ComicInfo><Number>2</Number></ComicInfo>".into()),
            },
        );
        archives.insert(
            "Vol 2/Chapter 3.cbz".into(),
            ArchiveChapter {
                files: vec![file("01.jpg")],
                comicinfo_xml: None,
            },
        );
        let files = vec![
            file("Vol 1/Chapter 2/01.jpg"),
            file("Vol 1/Chapter 2/ComicInfo.xml"),
            file("Vol 1/Chapter 5/01.jpg"),
            file("Vol 1/Chapter 5/ComicInfo.xml"),
            file("Vol 1/Chapter 10/01.jpg"),
            file("Vol 1/Chapter 10/02.jpg"),
            file("Special/Prologue/01.jpg"),
            file("Vol 2/Chapter 2.cbz"),
            file("Vol 2/Chapter 3.cbz"),
        ];
        let expected = vec![
            "Vol 1/Chapter 2/01.jpg",
            "Vol 2/Chapter 2.cbz/01.jpg",
            "Vol 2/Chapter 3.cbz/01.jpg",
            "Vol 1/Chapter 5/01.jpg",
            "Vol 1/Chapter 10/01.jpg",
            "Vol 1/Chapter 10/02.jpg",
            "Special/Prologue/01.jpg",
        ];

        let mut orders: Vec<Vec<ListedFile>> = Vec::new();
        for shift in 0..files.len() {
            let mut rotated = files.clone();
            rotated.rotate_left(shift);
            orders.push(rotated);
        }
        let mut reversed = files.clone();
        reversed.reverse();
        orders.push(reversed);
        for seed in 0..16 {
            orders.push(shuffled(&files, seed));
        }

        for (index, order) in orders.iter().enumerate() {
            let catalog = build(order, true, xml.clone(), archives.clone()).expect("catalog");
            let keys: Vec<&str> = catalog.pages.iter().map(|page| page.key.as_str()).collect();
            assert_eq!(keys, expected, "第 {index} 种输入顺序");
        }
    }
}
