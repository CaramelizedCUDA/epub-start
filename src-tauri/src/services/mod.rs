mod catalog_service;
mod comic_service;
mod cover_cache_service;
mod format_service;
mod image_service;
mod import_inspector;
mod library_service;
mod notes_service;
#[cfg(feature = "b3-diagnostics")]
mod private_data_report;
mod reading_activity_service;
mod search_service;
mod settings_service;

pub use catalog_service::*;
pub use comic_service::{comic_outline, read_comic_folder_page, set_comic_reading_preferences};
pub use cover_cache_service::CoverCache;
pub use format_service::{
    normalize_entry_path, parse_book_metadata, read_book_resource, read_book_resource_meta,
    read_book_resource_range,
};
pub use image_service::save_book_image;
pub use import_inspector::{
    commit_import_candidates, inspect_import_sources, ImportInspectionRegistry,
};
pub use library_service::{
    delete_book, get_reading_progress, import_book, list_books, open_book, relocate_book,
    save_reading_location, save_reading_progress, set_txt_book_encoding,
};
pub use notes_service::{create_note, delete_note, list_notes, update_note};
#[cfg(feature = "b3-diagnostics")]
pub use private_data_report::{collect_private_data_report, PrivateDataReport};
pub use reading_activity_service::*;
pub use search_service::{
    cancel_search_index, ensure_series_search_index, get_search_index_status,
    recover_interrupted_search_tasks, search_series, SearchTaskRegistry,
};
pub use settings_service::{
    clear_book_reading_settings, get_global_reading_settings, get_reading_settings,
    save_book_reading_settings, save_global_reading_settings,
};

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
