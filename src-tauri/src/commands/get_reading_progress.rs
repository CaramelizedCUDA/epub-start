use std::sync::Arc;

use crate::commands::{run_blocking, AppState};
use crate::db::models::ReadingProgress;
use crate::services;

/// Returns the saved reading progress for the given book, or null
/// (JSON null) if no progress has been recorded yet.
#[tauri::command]
pub async fn get_reading_progress(
    state: tauri::State<'_, AppState>,
    book_id: String,
) -> Result<Option<ReadingProgress>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::get_reading_progress(&db, &book_id)).await
}
