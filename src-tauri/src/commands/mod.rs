use rusqlite::Connection;
use std::sync::{Arc, Mutex};

#[cfg(feature = "b3-diagnostics")]
pub mod b3_diagnostics;
pub mod catalog;
pub mod delete_book;
pub mod get_reading_progress;
pub mod import_book;
pub mod list_books;
pub mod multiformat;
pub mod notes;
pub mod open_book;
pub mod reading_activity;
pub mod relocate_book;
pub mod save_book_image;
pub mod save_reading_progress;
pub mod search;
pub mod select_epub_sources;
pub mod settings;

/// Application-wide state managed by Tauri.
pub struct AppState {
    pub _instance_lock: Option<std::fs::File>,
    pub db: Arc<Mutex<Connection>>,
    pub cover_cache: crate::services::CoverCache,
    pub source_manager: crate::source::SourceManager,
    pub search_tasks: crate::services::SearchTaskRegistry,
    pub import_inspections: crate::services::ImportInspectionRegistry,
}
