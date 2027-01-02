use tauri::{AppHandle, Manager};

use crate::commands::{run_blocking, AppState};
use crate::db::models::ReadingProgress;
use crate::services;

/// Returns the saved reading position for the given book, or null
/// (JSON null) if no progress has been recorded yet.
///
/// An EPUB position saved against a different revision of the file comes back
/// without a locator, so the reader opens at a safe position instead of being
/// restored into content the stored CFI no longer describes.
#[tauri::command]
pub async fn get_reading_progress(
    app: AppHandle,
    book_id: String,
) -> Result<Option<ReadingProgress>, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::get_reading_progress(&app, &state.db, &state.source_manager, &book_id)
    })
    .await
}
