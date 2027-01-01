use std::sync::Arc;

use crate::commands::{run_blocking, AppState};
use crate::db::models::ReadingProgress;
use crate::services;

/// Persists the current reading position.
///
/// location_cfi must be a non-empty EPUB CFI string within the character
/// limit, progression must be in the range [0.0, 1.0], and the target
/// book must be an EPUB. Uses upsert semantics so repeated saves are
/// idempotent. Validation, timestamps and the post-upsert re-query live
/// in services::save_reading_progress.
#[tauri::command]
pub async fn save_reading_progress(
    state: tauri::State<'_, AppState>,
    book_id: String,
    location_cfi: String,
    progression: f64,
) -> Result<ReadingProgress, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::save_reading_progress(&db, book_id, location_cfi, progression))
        .await
}
