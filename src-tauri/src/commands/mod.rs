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

/// Runs a blocking command body on Tauri's blocking thread pool so SQLite and
/// file I/O never execute on the main thread or occupy a Tokio worker thread.
/// Locks are acquired and released entirely inside `task`; none are held across
/// the await. Joining only fails if the blocking task panics.
pub(crate) async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "INTERNAL_ERROR: background command task failed".to_string())?
}
