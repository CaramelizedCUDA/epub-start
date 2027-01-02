use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BookFormat {
    Epub,
    Txt,
    Pdf,
    Cbz,
    Cbr,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    DesktopPath,
    AndroidContentUri,
    ManagedOriginal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadingModel {
    Reflowable,
    FixedPage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FormatCapabilities {
    pub reading_model: ReadingModel,
    pub toc: bool,
    pub search: bool,
    pub notes: bool,
    pub encoding_override: bool,
    pub image_export: bool,
}

impl FormatCapabilities {
    pub fn for_format(format: &BookFormat) -> Self {
        match format {
            BookFormat::Epub => Self {
                reading_model: ReadingModel::Reflowable,
                toc: true,
                search: true,
                notes: true,
                encoding_override: false,
                image_export: true,
            },
            BookFormat::Txt => Self {
                reading_model: ReadingModel::Reflowable,
                toc: true,
                search: true,
                notes: true,
                encoding_override: true,
                image_export: false,
            },
            BookFormat::Cbz => Self {
                reading_model: ReadingModel::FixedPage,
                toc: true,
                search: false,
                notes: false,
                encoding_override: false,
                image_export: false,
            },
            BookFormat::Pdf | BookFormat::Cbr => Self {
                reading_model: ReadingModel::FixedPage,
                toc: false,
                search: false,
                notes: false,
                encoding_override: false,
                image_export: false,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TxtBookEncodingState {
    pub book_id: String,
    pub encoding_override: String,
    pub detected_encoding: String,
    pub effective_encoding: String,
    pub content_revision: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BookStatus {
    Available,
    Missing,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Book {
    pub id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub format: BookFormat,
    pub cover_cache_path: Option<String>,
    pub source_locator: String,
    pub source_kind: SourceKind,
    pub file_size_bytes: i64,
    pub last_modified_ts: i64,
    pub package_identifier: Option<String>,
    pub status: BookStatus,
    pub status_detail: Option<String>,
    pub added_at: i64,
    pub updated_at: i64,
}

/// Public-facing book summary without sensitive source-locator fields.
/// Used by `list_books` so the renderer never sees absolute paths or
/// `content://` URIs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookSummary {
    pub id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub format: BookFormat,
    pub cover_cache_path: Option<String>,
    pub file_size_bytes: i64,
    pub last_modified_ts: i64,
    pub package_identifier: Option<String>,
    pub status: BookStatus,
    pub status_detail: Option<String>,
    pub added_at: i64,
    pub updated_at: i64,
}

impl From<Book> for BookSummary {
    fn from(b: Book) -> Self {
        BookSummary {
            id: b.id,
            title: b.title,
            authors: b.authors,
            format: b.format,
            cover_cache_path: b.cover_cache_path,
            file_size_bytes: b.file_size_bytes,
            last_modified_ts: b.last_modified_ts,
            package_identifier: b.package_identifier,
            status: b.status,
            status_detail: b.status_detail,
            added_at: b.added_at,
            updated_at: b.updated_at,
        }
    }
}

// IPC types
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelectedSource {
    pub source_locator: String,
    pub source_kind: SourceKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadingProgress {
    pub book_id: String,
    pub location_kind: Option<String>,
    pub location_version: Option<i64>,
    pub location_payload: Option<String>,
    pub content_revision: Option<String>,
    pub progression: Option<f64>,
    pub updated_at: i64,
}

// Command return types
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenBookResult {
    pub book: Book,
    pub epub_root_url: String,
    pub capabilities: FormatCapabilities,
    pub txt_encoding: Option<TxtBookEncodingState>,
    /// Revision of the content this open resolved to, when the format computes
    /// one while opening (EPUB). Readers echo it back with every saved position
    /// so a later open can tell whether the saved locator still describes the
    /// same content.
    pub content_revision: Option<String>,
}

fn default_epub_cfi_anchor_kind() -> String {
    "epub_cfi".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Note {
    pub id: String,
    pub book_id: String,
    #[serde(default = "default_epub_cfi_anchor_kind")]
    pub anchor_kind: String,
    #[serde(default)]
    pub anchor_payload: Option<String>,
    #[serde(default)]
    pub content_revision: Option<String>,
    pub cfi_start: Option<String>,
    pub cfi_end: Option<String>,
    pub cfi_range: Option<String>,
    pub selected_text: String,
    pub content: String,
    pub color: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateNoteInput {
    pub book_id: String,
    #[serde(default = "default_epub_cfi_anchor_kind")]
    pub anchor_kind: String,
    #[serde(default)]
    pub anchor_payload: Option<String>,
    #[serde(default)]
    pub content_revision: Option<String>,
    #[serde(default)]
    pub cfi_start: Option<String>,
    #[serde(default)]
    pub cfi_end: Option<String>,
    #[serde(default)]
    pub cfi_range: Option<String>,
    pub selected_text: String,
    pub content: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateNoteInput {
    pub id: String,
    #[serde(default = "default_epub_cfi_anchor_kind")]
    pub anchor_kind: String,
    #[serde(default)]
    pub anchor_payload: Option<String>,
    #[serde(default)]
    pub content_revision: Option<String>,
    #[serde(default)]
    pub cfi_start: Option<String>,
    #[serde(default)]
    pub cfi_end: Option<String>,
    #[serde(default)]
    pub cfi_range: Option<String>,
    pub selected_text: String,
    pub content: String,
    pub color: String,
}

// Multi-format import pipeline models (P3.1+)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportCandidate {
    pub candidate_id: String,
    pub suggested_title: String,
    pub detected_format: Option<BookFormat>,
    pub file_size_bytes: i64,
    pub detected_encoding: Option<String>,
    pub importable: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportInspectionResult {
    pub inspection_id: String,
    pub candidates: Vec<ImportCandidate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportCandidateSelection {
    pub candidate_id: String,
    #[serde(default)]
    pub encoding_override: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportCandidateFailure {
    pub candidate_id: String,
    pub suggested_title: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitImportResult {
    pub imported: Vec<Book>,
    pub failed: Vec<ImportCandidateFailure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadingSettings {
    pub theme: String,
    pub font_family: String,
    pub font_size_px: i64,
    pub line_height_multiplier: f64,
    pub paragraph_spacing_multiplier: f64,
    pub text_indent_em: f64,
    pub margin_top_px: i64,
    pub margin_bottom_px: i64,
    pub margin_left_percent: i64,
    pub margin_right_percent: i64,
    pub max_column_width_px: i64,
    pub flow: String,
    pub spread: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookReadingSettings {
    pub book_id: String,
    pub theme: Option<String>,
    pub font_family: Option<String>,
    pub font_size_px: Option<i64>,
    pub line_height_multiplier: Option<f64>,
    pub paragraph_spacing_multiplier: Option<f64>,
    pub text_indent_em: Option<f64>,
    pub margin_top_px: Option<i64>,
    pub margin_bottom_px: Option<i64>,
    pub margin_left_percent: Option<i64>,
    pub margin_right_percent: Option<i64>,
    pub max_column_width_px: Option<i64>,
    pub flow: Option<String>,
    pub spread: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadingSettingsResult {
    pub effective: ReadingSettings,
    pub global: ReadingSettings,
    pub book_override: Option<BookReadingSettings>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadingSettingsInput {
    pub theme: String,
    pub font_family: String,
    pub font_size_px: i64,
    pub line_height_multiplier: f64,
    pub paragraph_spacing_multiplier: f64,
    pub text_indent_em: f64,
    pub margin_top_px: i64,
    pub margin_bottom_px: i64,
    pub margin_left_percent: i64,
    pub margin_right_percent: i64,
    pub max_column_width_px: i64,
    pub flow: String,
    pub spread: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookReadingSettingsInput {
    pub book_id: String,
    pub theme: Option<String>,
    pub font_family: Option<String>,
    pub font_size_px: Option<i64>,
    pub line_height_multiplier: Option<f64>,
    pub paragraph_spacing_multiplier: Option<f64>,
    pub text_indent_em: Option<f64>,
    pub margin_top_px: Option<i64>,
    pub margin_bottom_px: Option<i64>,
    pub margin_left_percent: Option<i64>,
    pub margin_right_percent: Option<i64>,
    pub max_column_width_px: Option<i64>,
    pub flow: Option<String>,
    pub spread: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(dead_code)]
pub struct Series {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateSeriesInput {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateSeriesInput {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookSeries {
    pub book_id: String,
    pub series_id: String,
    pub volume_label: String,
    pub sort_order: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SeriesBookPosition {
    pub book_id: String,
    pub sort_order: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TagGroup {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateTagGroupInput {
    pub name: String,
    pub sort_order: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateTagGroupInput {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tag {
    pub id: String,
    pub group_id: Option<String>,
    pub name: String,
    pub color: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateTagInput {
    pub group_id: Option<String>,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateTagInput {
    pub id: String,
    pub group_id: Option<String>,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookTag {
    pub tag: Tag,
    pub inherited_from_series: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchTaskStatus {
    pub task_id: String,
    pub series_id: String,
    pub status: String,
    pub indexed_documents: i64,
    pub total_documents: i64,
    pub error_detail: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchIndexStatus {
    pub series_id: String,
    pub status: String,
    pub indexed_documents: i64,
    pub total_documents: i64,
    pub error_detail: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResult {
    pub book_id: String,
    pub locator_kind: String,
    pub locator_key: String,
    pub locator_payload: String,
    pub spine_index: Option<i64>,
    pub href: Option<String>,
    pub title: String,
    pub snippet: String,
    /// B2 keeps this null; EPUB.js resolves an exact CFI after opening `href`.
    pub cfi: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadingActivityState {
    Visible,
    Paused,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadingActivityReceipt {
    pub session_id: String,
    pub sequence: i64,
    pub state: ReadingActivityState,
    pub accepted_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadingOverviewPeriod {
    Day,
    Week,
    Month,
    Quarter,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadingTimeBucketKind {
    Hour,
    Day,
    Week,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadingDurationBucket {
    pub kind: ReadingTimeBucketKind,
    pub start_local_date: String,
    pub end_local_date: String,
    pub hour: Option<i64>,
    pub reading_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadingDurationSummary {
    pub period: ReadingOverviewPeriod,
    pub range_start_local_date: String,
    pub range_end_local_date: String,
    pub total_reading_ms: i64,
    pub buckets: Vec<ReadingDurationBucket>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContinueReadingItem {
    pub book: BookSummary,
    pub progress: Option<ReadingProgress>,
    pub last_read_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReadingRecommendationReason {
    NextInSeries {
        series_id: String,
        series_name: String,
        previous_book_title: String,
    },
    UnfinishedReturn {
        days_since_last_read: i64,
    },
    UnstartedInLibrary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadingRecommendation {
    pub book: BookSummary,
    pub reason: ReadingRecommendationReason,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryReadingOverview {
    pub duration: ReadingDurationSummary,
    pub continue_reading: Option<ContinueReadingItem>,
    pub recommendations: Vec<ReadingRecommendation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReadingFootprintScope {
    Year { year: i64 },
    All,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadingFootprintDay {
    pub local_date: String,
    pub reading_ms: i64,
    pub distinct_books: i64,
    pub distinct_series: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ReadingFootprintTotals {
    pub reading_ms: i64,
    pub active_days: i64,
    pub distinct_books: i64,
    pub distinct_series: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadingFootprintYear {
    pub year: i64,
    pub totals: ReadingFootprintTotals,
    pub days: Vec<ReadingFootprintDay>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadingFootprint {
    pub scope: ReadingFootprintScope,
    pub totals: ReadingFootprintTotals,
    pub first_local_date: Option<String>,
    pub last_local_date: Option<String>,
    pub years: Vec<ReadingFootprintYear>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReadingHistoryScope {
    Session { session_id: String },
    Date { local_date: String },
    Book { recorded_book_id: String },
    All,
}

/// 漫画阅读器一次拿到的目录。页面字节不在这里，图片仍走原来的书籍协议。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComicChapterInfo {
    pub title: String,
    pub number_label: Option<String>,
    pub page_start: u32,
    pub page_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComicPageInfo {
    pub index: u32,
    pub key: String,
    pub chapter_index: u32,
    pub entry_crc32: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComicOutline {
    pub content_revision: String,
    pub reading_direction: String,
    pub metadata_direction: Option<String>,
    pub direction_override: Option<String>,
    pub page_layout: String,
    pub chapters: Vec<ComicChapterInfo>,
    pub pages: Vec<ComicPageInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteReadingHistoryResult {
    pub deleted_sessions: i64,
    pub deleted_segments: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn book_summary_never_serializes_source_locator_or_source_kind() {
        let summary = BookSummary::from(Book {
            id: "b1".into(),
            title: "Title".into(),
            authors: vec!["Author".into()],
            format: BookFormat::Epub,
            cover_cache_path: None,
            source_locator: "/secret/host/path/book.epub".into(),
            source_kind: SourceKind::DesktopPath,
            file_size_bytes: 1024,
            last_modified_ts: 1,
            package_identifier: None,
            status: BookStatus::Available,
            status_detail: None,
            added_at: 1,
            updated_at: 1,
        });
        let value = serde_json::to_value(&summary).unwrap();
        let obj = value.as_object().unwrap();
        assert!(!obj.contains_key("source_locator"));
        assert!(!obj.contains_key("source_kind"));
    }

    #[test]
    fn book_format_forbids_zip_and_uses_snake_case() {
        for (variant, wire) in [
            (BookFormat::Epub, "\"epub\""),
            (BookFormat::Txt, "\"txt\""),
            (BookFormat::Pdf, "\"pdf\""),
            (BookFormat::Cbz, "\"cbz\""),
            (BookFormat::Cbr, "\"cbr\""),
        ] {
            assert_eq!(serde_json::to_string(&variant).unwrap(), wire);
        }
        assert!(serde_json::from_str::<BookFormat>("\"zip\"").is_err());
    }
}
