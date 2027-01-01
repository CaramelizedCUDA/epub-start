use std::sync::Arc;

use crate::commands::{run_blocking, AppState};
use crate::db::models::BookSummary;
use crate::services;

/// Returns every book in the library ordered by most recently updated.
/// Source-locator fields are excluded from the response for privacy.
#[tauri::command]
pub async fn list_books(state: tauri::State<'_, AppState>) -> Result<Vec<BookSummary>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::list_books(&db)).await
}
